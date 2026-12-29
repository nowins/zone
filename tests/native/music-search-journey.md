# Native artist search relevance journey

This is a narrow, isolated Windows Release regression. It must run through
the existing native artifact runner with a fresh report and CI identity;
it never opens user media, starts playback or uses online metadata.

Generate the independent synthetic tagged FLAC fixture once in a fresh
directory (FFmpeg and FFprobe installed); reuse its exact manifest for both
old and new artifacts:

```powershell
node tests/native/musicSearchFixture.mjs .tmp/search-fixture
node tests/run-native-artifact.mjs --search-journey --search-fixture .tmp/search-fixture/fixture.json --manifest <build-info.json> --driver <msedgedriver.exe> --report <fresh-report>
```

The fixture scanner must return exactly those seven file identities and
title/artist/album tags, otherwise the test cannot make a relevance claim.
The real search input receives `ＭＩＸ`, then checks grouped top five and full
artist filter relevance. Open the actual `Mix 夜航` detail and return to
search, preserving query, filter, focus, rank and measurable scrollbar
position when scrollable. The fixture files, track IDs, queue, active
track and listening history are unchanged; no playback is requested.

Old artifacts are expected to fail only the relevance checks if they have
the diagnosed alphabetical reconstruction defect; the remaining checks
must still run and retain their own dispositions. The runner's overall
exit/result is failed whenever any case fails. Actual screenshots and
`music-library-search.json` report observed alongside expected identities.
This does not certify full desktop large-library response, pinyin support,
or metadata-edit workflows.
