// Minimal fake host registry used by React playback tests. It models the
// production token's issue/touch/release identity, not file content validation.
export function mediaFixture() {
  let sequence=0;
  const leases=new Map();
  return (name,args={})=>{
    if(name==="music_media_open"){
      const token=args.trackId+"-"+(++sequence);
      leases.set(token,args.trackId);
      return token;
    }
    if(name==="music_media_touch")return leases.has(args.token);
    if(name==="music_media_close")leases.delete(args.token);
  };
}
export function logicalMedia(source){
  return source.startsWith("music-")?"music:"+source.slice(6).replace(/-\d+$/,""):source;
}
