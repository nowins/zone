import { useState } from "react";

// Legacy test seeds describe recording IDs. Give each actual row a stable
// test-only occurrence ID and derive the unique cursor when the seed knows
// only an unambiguous recording. Production migration does not guess.
export function occurrenceRows(ids) {
  const counts=new Map();
  return ids.map(trackId=>{
    const ordinal=(counts.get(trackId)??0)+1;
    counts.set(trackId,ordinal);
    return {entryId:`fixture-${trackId}-${ordinal}`,trackId};
  });
}
export function fixtureEntryId(trackId,ordinal=1) { return `fixture-${trackId}-${ordinal}`; }
export function useQueueFixture(activeTrackId, initial=[]) {
  const [queueEntries,setQueueEntries]=useState(()=>occurrenceRows(initial));
  const [cursor,setActiveQueueEntryId]=useState(null);
  const matches=queueEntries.filter(entry=>entry.trackId===activeTrackId);
  const activeQueueEntryId=matches.some(entry=>entry.entryId===cursor) ? cursor : matches.length===1 ? matches[0].entryId : null;
  const queue=queueEntries.map(entry=>entry.trackId);
  const setQueue=ids=>setQueueEntries(occurrenceRows(ids));
  return {queue,setQueue,queueEntries,setQueueEntries,activeQueueEntryId,setActiveQueueEntryId};
}
