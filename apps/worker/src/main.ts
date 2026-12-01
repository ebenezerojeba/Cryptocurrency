import { readWorkerConfig, startWorker } from "./worker.ts";

// If leadership is lost, exit at once. The process supervisor restarts it, and it waits its turn again.
const stop = await startWorker(readWorkerConfig(process.env), () => process.exit(1));
console.log("worker: started");
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    console.log("worker: finishing current jobs");
    stop().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
