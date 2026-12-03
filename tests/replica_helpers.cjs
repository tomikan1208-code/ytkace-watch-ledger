const {createHash}=require("node:crypto");
exports.replicaHeaders=(d,token)=>({
  Authorization:"Bearer "+token,
  "X-WatchLedger-Video":d.video,
  "X-WatchLedger-Started":String(d.started),
  "X-WatchLedger-Digest":createHash("sha256")
    .update(JSON.stringify(d,["events","id","revision","started","video"])).digest("hex"),
});
