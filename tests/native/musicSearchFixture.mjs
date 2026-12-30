import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, writeFile, realpath, stat } from 'node:fs/promises';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hash, within, writeWave } from './artifactSupport.mjs';

const names=['A Mix 现场','Mix 夜航','深夜Remix','纯中文','Remix','Mix','风Mix'];
export const expectedAllArtists=['Mix','Mix 夜航','A Mix 现场','风Mix','Remix'];
export const expectedFilteredArtists=[...expectedAllArtists,'深夜Remix'];
const entries=names.map((artist,i)=>({
  file:`search-${i}.flac`,artist,title:`曲目 ${i} Live`,album:'夜航现场'
}));

function run(exe,args){
  const r=spawnSync(exe,args,{windowsHide:true,encoding:'utf8',timeout:30000,maxBuffer:1024*1024});
  if(r.status!==0)throw Error(`${exe}: ${r.stderr||r.error}`);
  return r.stdout;
}

/** Generate once, then copy exact hashed synthetic files to before/after runs. */
export async function createSearchFixture(directory){
  directory=resolve(directory);await mkdir(directory,{recursive:false});
  const source=join(directory,'non-music-wave');await mkdir(source);
  const rows=[];
  for(const [i,entry] of entries.entries()){
    const wav=join(source,`search-${i}.wav`),output=join(directory,entry.file);
    await writeWave(wav,{seconds:1+i/10});
    run('ffmpeg',['-v','error','-nostdin','-n','-i',wav,'-map_metadata','-1','-c:a','flac',
      '-fflags','+bitexact','-metadata',`title=${entry.title}`,'-metadata',`artist=${entry.artist}`,
      '-metadata',`album=${entry.album}`,output]);
    const probe=JSON.parse(run('ffprobe',['-v','error','-show_format','-show_streams','-of','json',output]));
    const tags=Object.fromEntries(Object.entries(probe.format.tags).map(([key,value])=>[key.toLowerCase(),value]));
    assert.deepEqual([tags.title,tags.artist,tags.album],[entry.title,entry.artist,entry.album]);
    assert.equal(probe.streams[0].codec_name,'flac');
    rows.push({...entry,sha256:hash(await readFile(output)),duration:probe.format.duration});
  }
  const manifest={format:'ZoneSyntheticSearchJourneyV1',query:'ＭＩＸ',
    expectedAllArtists,expectedFilteredArtists,tracks:rows};
  const path=join(directory,'fixture.json');
  await writeFile(path,JSON.stringify(manifest,null,2),{flag:'wx'});
  return path;
}

export async function copySearchFixture(manifestPath,media){
  const source=await realpath(dirname(resolve(manifestPath)));
  const path=await realpath(resolve(manifestPath));
  if(!within(source,path))throw Error('Unexpected fixture manifest location');
  const manifest=JSON.parse(await readFile(path,'utf8'));
  assert.equal(manifest.format,'ZoneSyntheticSearchJourneyV1');
  assert.equal(manifest.query,'ＭＩＸ');
  assert.deepEqual(manifest.expectedAllArtists,expectedAllArtists);
  assert.deepEqual(manifest.expectedFilteredArtists,expectedFilteredArtists);
  assert.deepEqual(manifest.tracks.map(({file,artist,title,album})=>({file,artist,title,album})),entries);
  const paths=[],originalHashes=[];
  for(const row of manifest.tracks){
    const file=await realpath(join(source,row.file));
    if(!within(source,file)||(await stat(file)).size>1024*1024)throw Error('Unsafe generated fixture file');
    const bytes=await readFile(file);
    assert.match(row.sha256,/^[a-f0-9]{64}$/);
    assert.equal(hash(bytes),row.sha256);
    const destination=join(media,row.file);
    await writeFile(destination,bytes,{flag:'wx'});
    paths.push(destination);originalHashes.push(row.sha256);
  }
  return {manifest,manifestSha256:hash(await readFile(path)),paths,originalHashes};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  if(process.argv.length!==3)throw Error('Usage: node musicSearchFixture.mjs <fresh directory>');
  console.log(await createSearchFixture(process.argv[2]));
}
