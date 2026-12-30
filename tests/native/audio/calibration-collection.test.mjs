import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeCalibrationRuns } from './real-audio.mjs';

const successful=()=>['native','compatible'].flatMap(route=>[0,1].map(repeat=>
  ({route,repeat,actualCaptureCompleted:true,classification:'calibration-observed'})));
test('only four distinct complete and strictly observed runs certify calibration',()=>{
  assert.deepEqual(summarizeCalibrationRuns(successful()),{
    completedCaptures:4,strictVerified:4,ok:true,classification:'calibration-observed'});
  assert.equal(summarizeCalibrationRuns(successful(),true).ok,false);
  const duplicateRun=successful();duplicateRun[2]={...duplicateRun[1]};
  assert.equal(summarizeCalibrationRuns(duplicateRun).ok,false);
});
test('collecting all safe captures cannot turn measurement failures into passes',()=>{
  const runs=successful();
  runs[1].classification='invalid-capture';
  runs[2].classification='unverified-analysis';
  runs[3].classification='unverified-calibration';
  assert.deepEqual(summarizeCalibrationRuns(runs),{
    completedCaptures:4,strictVerified:1,ok:false,classification:'unverified'});
});
test('an aborted safety or ownership attempt remains partial even with earlier good evidence',()=>{
  const runs=successful().slice(0,2);
  runs.push({route:'compatible',repeat:0,actualCaptureCompleted:false,classification:'invalid-capture-or-scenario'});
  assert.deepEqual(summarizeCalibrationRuns(runs,true),{
    completedCaptures:2,strictVerified:2,ok:false,classification:'unverified'});
});
