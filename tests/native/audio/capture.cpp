// Test-only process capture. Activation and event-buffer sequence adapted from
// Microsoft Windows-classic-samples/ApplicationLoopback, MIT, commit
// 0b4e48a88ba446f3d87c5f7df12b33a74899a1e1. See MICROSOFT-LICENSE.txt.
// No endpoint selection, render clients, microphone, system loopback, or mixer APIs.
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <audioclient.h>
#include <audioclientactivationparams.h>
#include <mmdeviceapi.h>
#include <mmreg.h>
#include <bcrypt.h>
#include <tlhelp32.h>
#include <wrl.h>
#include <algorithm>
#include <array>
#include <cstdint>
#include <cwctype>
#include <filesystem>
#include <iostream>
#include <sstream>
#include <stdexcept>
#include <string>
#include <vector>

using Microsoft::WRL::ComPtr;
using Microsoft::WRL::FtmBase;
using Microsoft::WRL::Make;
using Microsoft::WRL::RuntimeClass;
using Microsoft::WRL::RuntimeClassFlags;
using Microsoft::WRL::ClassicCom;

struct Handle {
    HANDLE h = nullptr;
    explicit Handle(HANDLE value = nullptr) : h(value) {}
    ~Handle() { if (good()) CloseHandle(h); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    bool good() const { return h && h != INVALID_HANDLE_VALUE; }
};
static void require(bool ok, const char* message) { if (!ok) throw std::runtime_error(message); }
static void check(HRESULT hr, const char* message) {
    if (FAILED(hr)) { std::ostringstream out; out << message << " (0x" << std::hex << static_cast<unsigned long>(hr) << ")"; throw std::runtime_error(out.str()); }
}
static uint64_t number(const wchar_t* value) {
    std::wstring text(value); require(!text.empty() && std::all_of(text.begin(), text.end(), [](wchar_t c){return c>=L'0'&&c<=L'9';}), "Expected unsigned decimal integer");
    return std::stoull(text);
}
static bool same(const std::wstring& a, const std::wstring& b) { return CompareStringOrdinal(a.c_str(), -1, b.c_str(), -1, TRUE) == CSTR_EQUAL; }
static std::wstring image(HANDLE process) {
    std::wstring name(32768, L'\0'); DWORD size=static_cast<DWORD>(name.size());
    require(QueryFullProcessImageNameW(process, 0, name.data(), &size)!=0, "Cannot verify process image"); name.resize(size);return name;
}
static uint64_t creation(HANDLE process) {
    FILETIME created{}, ended{}, kernel{}, user{};
    require(GetProcessTimes(process,&created,&ended,&kernel,&user)!=0,"Cannot verify process creation time");
    return (static_cast<uint64_t>(created.dwHighDateTime)<<32)|created.dwLowDateTime;
}
static void alive(HANDLE process) { require(WaitForSingleObject(process,0)==WAIT_TIMEOUT,"Target process exited or could not be validated"); }
static std::string ascii(const std::wstring& value) {
    require(std::all_of(value.begin(),value.end(),[](wchar_t c){return c>=32&&c<127;}),"Expected ASCII manifest value");
    std::string out;out.reserve(value.size());for(wchar_t valuePart:value)out.push_back(static_cast<char>(valuePart));return out;
}
static void identity_shape(const std::string& id,const std::string& sha) {
    const std::string prefix="com.zone.player.ci.run-";
    require(id.size()>prefix.size()&&id.size()<=160&&id.rfind(prefix,0)==0&&std::all_of(id.begin()+prefix.size(),id.end(),[](char c){return (c>='a'&&c<='z')||(c>='0'&&c<='9')||c=='-';}),"Not an isolated Zone CI identity");
    require(sha.size()==64&&std::all_of(sha.begin(),sha.end(),[](char c){return(c>='a'&&c<='f')||(c>='0'&&c<='9');}),"Invalid expected executable SHA256");
}
struct Sha256 {
    BCRYPT_ALG_HANDLE alg=nullptr; BCRYPT_HASH_HANDLE hash=nullptr; std::vector<UCHAR> object;
    Sha256() {
        require(BCryptOpenAlgorithmProvider(&alg,BCRYPT_SHA256_ALGORITHM,nullptr,0)>=0,"Cannot initialize SHA256");
        DWORD length=0,got=0;
        require(BCryptGetProperty(alg,BCRYPT_OBJECT_LENGTH,reinterpret_cast<PUCHAR>(&length),sizeof(length),&got,0)>=0,"Cannot query SHA256");
        object.resize(length);
        require(BCryptCreateHash(alg,&hash,object.data(),length,nullptr,0,0)>=0,"Cannot create SHA256");
    }
    ~Sha256(){if(hash)BCryptDestroyHash(hash);if(alg)BCryptCloseAlgorithmProvider(alg,0);}
    void add(UCHAR* data,DWORD length){require(BCryptHashData(hash,data,length,0)>=0,"SHA256 update failed");}
    std::string finish(){std::array<UCHAR,32> result{};require(BCryptFinishHash(hash,result.data(),static_cast<ULONG>(result.size()),0)>=0,"SHA256 finish failed");std::string out;const char* digits="0123456789abcdef";for(auto n:result){out+=digits[n>>4];out+=digits[n&15];}return out;}
};

struct Target {
    DWORD pid; uint64_t started; std::string sha,id; Handle process,exe;
    Target(DWORD processId,const std::wstring& path,const std::string& expectedSha,const std::string& identity,uint64_t expectedTime)
        :pid(processId),started(0),sha(expectedSha),id(identity),process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE,FALSE,pid)),
         exe(CreateFileW(path.c_str(),GENERIC_READ,FILE_SHARE_READ,nullptr,OPEN_EXISTING,FILE_ATTRIBUTE_NORMAL,nullptr)) {
        identity_shape(id,sha);require(pid!=0&&process.good()&&exe.good(),"Cannot verify isolated target or executable");
        require(std::filesystem::path(path).is_absolute()&&same(std::filesystem::path(path).filename().wstring(),L"zone-player.exe"),"Expected absolute isolated Zone executable path");
        require(same(image(process.h),path),"PID belongs to a different executable path");
        alive(process.h);started=creation(process.h);require(expectedTime==0||expectedTime==started,"PID creation time differs");
        Sha256 digest;std::array<UCHAR,65536> bytes{};std::string tail;bool embedded=false;DWORD read=0;
        do {
            require(ReadFile(exe.h,bytes.data(),static_cast<DWORD>(bytes.size()),&read,nullptr)!=0,"Cannot read exact executable");
            if(read){digest.add(bytes.data(),read);tail.append(reinterpret_cast<const char*>(bytes.data()),read);if(tail.find(id)!=std::string::npos)embedded=true;if(tail.size()>=id.size())tail.erase(0,tail.size()-id.size()+1);}
        }while(read);
        require(embedded&&digest.finish()==sha,"Executable SHA256 or embedded CI identity differs");alive(process.h);
    }
    // The runner controls the root and a private WebView profile. Reject any
    // unexpected target descendants rather than capturing them deliberately.
    // A capture still requires the runner's private-profile audit (see README).
    void tree() const {
        alive(process.h);Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0));require(snapshot.good(),"Cannot inspect process tree");
        std::vector<PROCESSENTRY32W> entries;PROCESSENTRY32W p{};p.dwSize=sizeof(p);
        require(Process32FirstW(snapshot.h,&p)!=0,"Cannot enumerate process tree");do{entries.push_back(p);}while(Process32NextW(snapshot.h,&p));
        require(GetLastError()==ERROR_NO_MORE_FILES,"Incomplete process tree snapshot");
        std::vector<DWORD> descendants{pid}; size_t cursor=0;
        while(cursor<descendants.size()){
            const DWORD parent=descendants[cursor++];
            for(const auto& child:entries){
                if(child.th32ParentProcessID!=parent||std::find(descendants.begin(),descendants.end(),child.th32ProcessID)!=descendants.end())continue;
                Handle opened(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION|SYNCHRONIZE,FALSE,child.th32ProcessID));require(opened.good(),"Cannot verify target descendant");
                if(WaitForSingleObject(opened.h,0)!=WAIT_TIMEOUT)continue;
                require(creation(opened.h)>=started,"Unexpected process ancestry");
                auto path=image(opened.h);auto lower=path;std::transform(lower.begin(),lower.end(),lower.begin(),[](wchar_t c){return std::towlower(c);});
                if(!same(std::filesystem::path(path).filename().wstring(),L"msedgewebview2.exe")||lower.find(L"\\microsoft\\edgewebview\\application\\")==std::wstring::npos){
                    // Preserve exactly the failed check, without inspecting other
                    // processes' command lines or weakening the capture whitelist.
                    const int n=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,path.data(),static_cast<int>(path.size()),nullptr,0,nullptr,nullptr);
                    std::string display(n>0?static_cast<size_t>(n):0,'\0');
                    if(n>0)WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,path.data(),static_cast<int>(path.size()),display.data(),n,nullptr,nullptr);
                    std::ostringstream reason;reason<<"Unexpected target descendant; capture refused (parent="<<parent<<", pid="<<child.th32ProcessID<<", created="<<creation(opened.h)<<", image="<<display<<")";
                    throw std::runtime_error(reason.str());
                }
                descendants.push_back(child.th32ProcessID);
            }
        }alive(process.h);
    }
};

// The Microsoft sample uses an agile WRL completion handler. This compact
// command-line QA variant uses a single event-driven capture loop rather
// than the sample's MF/WIL work-queue and WAV writer.
class Activation final : public RuntimeClass<RuntimeClassFlags<ClassicCom>, FtmBase, IActivateAudioInterfaceCompletionHandler> {
public:
    Handle event{CreateEventW(nullptr,FALSE,FALSE,nullptr)};
    ComPtr<IAudioClient> client; HRESULT result=E_UNEXPECTED;
    IFACEMETHODIMP ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
        HRESULT actual=E_UNEXPECTED; ComPtr<IUnknown> resultObject;
        result=operation->GetActivateResult(&actual,&resultObject);
        if(SUCCEEDED(result))result=actual;
        if(SUCCEEDED(result))result=resultObject.As(&client);
        SetEvent(event.h);return S_OK;
    }
};
struct ComScope { ComScope(){check(CoInitializeEx(nullptr,COINIT_MULTITHREADED),"COM initialization failed");} ~ComScope(){CoUninitialize();} };
static void write_exact(HANDLE f,const void* data,DWORD count) { DWORD done=0;require(WriteFile(f,data,count,&done,nullptr)&&done==count,"Capture evidence write failed"); }
static void write_text(HANDLE f,const std::string& value){require(value.size()<=MAXDWORD,"Evidence record too large");write_exact(f,value.data(),static_cast<DWORD>(value.size()));}
static LONGLONG qpc(){LARGE_INTEGER value{};require(QueryPerformanceCounter(&value)!=0,"QPC unavailable");return value.QuadPart;}
static HANDLE new_output(const std::wstring& prefix,const wchar_t* suffix){return CreateFileW((prefix+suffix).c_str(),GENERIC_WRITE,0,nullptr,CREATE_NEW,FILE_ATTRIBUTE_NORMAL,nullptr);}

static void capture(Target& target,bool floating,DWORD duration,const std::wstring& prefix){
    require(duration>=100&&duration<=120000,"Capture duration must be 100..120000 ms");
    require(std::filesystem::path(prefix).is_absolute(),"Capture output prefix must be absolute");
    target.tree();ComScope com;
    auto handler=Make<Activation>();require(handler&&handler->event.good(),"Cannot allocate activation completion handler");
    AUDIOCLIENT_ACTIVATION_PARAMS params{};params.ActivationType=AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.ProcessLoopbackMode=PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    params.ProcessLoopbackParams.TargetProcessId=target.pid;
    PROPVARIANT activation{};activation.vt=VT_BLOB;activation.blob.cbSize=sizeof(params);activation.blob.pBlobData=reinterpret_cast<BYTE*>(&params);
    ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
    check(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,__uuidof(IAudioClient),&activation,handler.Get(),&operation),"Process-loopback activation failed");
    HANDLE activationWait[]{target.process.h,handler->event.h};
    require(WaitForMultipleObjects(2,activationWait,FALSE,10000)==WAIT_OBJECT_0+1,"Activation timed out or target exited");
    check(handler->result,"Process-loopback activation result failed");require(handler->client!=nullptr,"No process-loopback audio client");target.tree();
    auto client=handler->client; Handle event(CreateEventW(nullptr,FALSE,FALSE,nullptr));require(event.good(),"Cannot create capture event");
    WAVEFORMATEX format{};format.wFormatTag=floating?WAVE_FORMAT_IEEE_FLOAT:WAVE_FORMAT_PCM;format.nChannels=2;format.nSamplesPerSec=44100;
    format.wBitsPerSample=floating?32:16;format.nBlockAlign=format.nChannels*format.wBitsPerSample/8;format.nAvgBytesPerSec=format.nSamplesPerSec*format.nBlockAlign;
    check(client->Initialize(AUDCLNT_SHAREMODE_SHARED,AUDCLNT_STREAMFLAGS_LOOPBACK|AUDCLNT_STREAMFLAGS_EVENTCALLBACK|AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,0,0,&format,nullptr),"Explicit selected capture format was not accepted");
    ComPtr<IAudioCaptureClient> reader;check(client->GetService(IID_PPV_ARGS(&reader)),"Cannot obtain capture buffer");check(client->SetEventHandle(event.h),"Capture event rejected");
    Handle pcm(new_output(prefix,L".pcm")), packets(new_output(prefix,L".packets.csv"));require(pcm.good()&&packets.good(),"Refusing existing or unavailable evidence files");
    write_text(packets.h,"packet_index,offset_frames,frames,device_position,qpc_100ns,flags\n");
    LARGE_INTEGER frequency{};require(QueryPerformanceFrequency(&frequency)!=0,"QPC frequency unavailable");
    check(client->Start(),"Capture start failed");
    struct Stop {IAudioClient* client;~Stop(){if(client)client->Stop();}} stopper{client.Get()};
    uint64_t offset=0,index=0;const auto start=qpc();const auto end=start+(frequency.QuadPart*duration)/1000;
    std::cout<<"{\"ready\":true,\"startQpc\":\""<<start<<"\",\"qpcFrequency\":\""<<frequency.QuadPart<<"\"}"<<std::endl;
    const auto frameBudget=static_cast<uint64_t>(format.nSamplesPerSec)*(duration+1000ull)/1000;
    auto nextTree=start+frequency.QuadPart/4;HANDLE wait[]{target.process.h,event.h};
    {
        while(qpc()<end){
            DWORD result=WaitForMultipleObjects(2,wait,FALSE,50);require(result==WAIT_TIMEOUT||result==WAIT_OBJECT_0+1,"Target exited or capture wait failed");
            auto now=qpc();if(now>=nextTree){target.tree();nextTree=now+frequency.QuadPart/4;}
            UINT32 available=0;check(reader->GetNextPacketSize(&available),"Capture packet size failed");
            while(available&&qpc()<end){
                alive(target.process.h);BYTE* data=nullptr;UINT32 frames=0;DWORD flags=0;UINT64 position=0,timestamp=0;
                check(reader->GetBuffer(&data,&frames,&flags,&position,&timestamp),"Capture GetBuffer failed");
                try{
                    require(frames>0&&frames<=1048576&&offset+frames<=frameBudget,"Capture exceeded declared budget");
                    const DWORD size=frames*format.nBlockAlign;
                    if(flags&AUDCLNT_BUFFERFLAGS_SILENT){std::vector<BYTE> silence(size,0);write_exact(pcm.h,silence.data(),size);}
                    else{require(data!=nullptr,"Capture packet unexpectedly has no PCM");write_exact(pcm.h,data,size);}
                    std::ostringstream record;record<<index<<','<<offset<<','<<frames<<','<<position<<','<<timestamp<<','<<flags<<'\n';write_text(packets.h,record.str());offset+=frames;index++;
                }catch(...){reader->ReleaseBuffer(frames);throw;}
                check(reader->ReleaseBuffer(frames),"Capture ReleaseBuffer failed");check(reader->GetNextPacketSize(&available),"Capture packet size failed");
            }
        }
    }
    check(client->Stop(),"Capture stop failed");stopper.client=nullptr;const auto stopped=qpc();target.tree();require(index>0,"No capture packets returned; capture invalid");
    require(FlushFileBuffers(pcm.h)&&FlushFileBuffers(packets.h),"Cannot flush capture evidence");
    Handle metadata(new_output(prefix,L".capture.json"));require(metadata.good(),"Cannot write capture completion record");
    std::ostringstream out;out<<"{\"format\":\"ZoneProcessLoopbackV1\",\"completed\":true,\"mode\":\"include_target_process_tree\",\"pid\":"<<target.pid<<",\"creationFileTime\":\""<<target.started<<"\",\"executableSha256\":\""<<target.sha<<"\",\"identifier\":\""<<target.id<<"\",\"sampleFormat\":\""<<(floating?"f32le":"s16le")<<"\",\"sampleRate\":44100,\"channels\":2,\"frames\":"<<offset<<",\"packets\":"<<index<<",\"durationMs\":"<<duration<<",\"qpcFrequency\":"<<frequency.QuadPart<<",\"startQpc\":\""<<start<<"\",\"stopQpc\":\""<<stopped<<"\"}\n";
    write_text(metadata.h,out.str());require(FlushFileBuffers(metadata.h)!=0,"Cannot flush capture completion record");
}

int wmain(int argc,wchar_t** argv){
    try{
        if(argc==2&&wcscmp(argv[1],L"clock")==0){LARGE_INTEGER frequency{};require(QueryPerformanceFrequency(&frequency)!=0,"QPC frequency unavailable");
            LASTINPUTINFO input{};input.cbSize=sizeof(input);require(GetLastInputInfo(&input)!=0,"Input monitor unavailable");MEMORYSTATUSEX memory{};memory.dwLength=sizeof(memory);require(GlobalMemoryStatusEx(&memory)!=0,"Memory monitor unavailable");
            std::cout<<"{\"qpc\":\""<<qpc()<<"\",\"frequency\":\""<<frequency.QuadPart<<"\",\"lastInputTick\":"<<input.dwTime<<",\"availableBytes\":"<<memory.ullAvailPhys<<"}\n";return 0;}
        if(argc==6&&wcscmp(argv[1],L"verify")==0){auto pid=number(argv[2]);require(pid<=MAXDWORD,"Invalid PID");Target target(static_cast<DWORD>(pid),argv[3],ascii(argv[4]),ascii(argv[5]),0);target.tree();std::cout<<"{\"pid\":"<<pid<<",\"creationFileTime\":\""<<target.started<<"\"}\n";return 0;}
        if(argc==10&&wcscmp(argv[1],L"capture")==0){auto pid=number(argv[2]),started=number(argv[3]),duration=number(argv[8]);require(pid<=MAXDWORD&&started!=0&&duration<=MAXDWORD,"Invalid target or duration");bool fp=wcscmp(argv[7],L"f32le")==0;require(fp||wcscmp(argv[7],L"s16le")==0,"Explicit sampleFormat is required");Target target(static_cast<DWORD>(pid),argv[4],ascii(argv[5]),ascii(argv[6]),started);capture(target,fp,static_cast<DWORD>(duration),argv[9]);return 0;}
        std::cerr<<"Usage: verify PID ABSOLUTE_EXE SHA256 CI_IDENTIFIER\n  capture PID CREATION_FILETIME ABSOLUTE_EXE SHA256 CI_IDENTIFIER s16le|f32le DURATION_MS ABSOLUTE_OUTPUT_PREFIX\n";return 2;
    }catch(const std::exception& error){std::cerr<<error.what()<<'\n';return 1;}
}
