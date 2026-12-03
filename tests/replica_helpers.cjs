const {createHash}=require("node:crypto");
exports.replicaHeaders=(d,token)=>({
  Authorization:"Bearer "+token,
  "X-WatchLedger-Video":d.video,
  "X-WatchLedger-Started":String(d.started),
  "X-WatchLedger-Digest":createHash("sha256")
    .update(JSON.stringify(d,["channel","events","id","revision","started","surface","title","video"])).digest("hex"),
});
