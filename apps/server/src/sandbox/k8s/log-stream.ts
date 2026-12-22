import { PassThrough } from "node:stream";
import type { Log } from "@kubernetes/client-node";
import { createLineSplitter } from "../line-splitter.js";

/** Stream a pod's stdout (follow) and forward complete lines. Resolves when the
 *  log stream closes (pod terminated). Lines are capped (`line-splitter.ts`):
 *  the pod's output is sandbox-controlled. */
export function streamPodLog(
  log: Log,
  namespace: string,
  pod: string,
  container: string,
  onLine: (line: string) => void,
  opts?: { maxLineChars?: number },
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stream = new PassThrough();
    const splitter = createLineSplitter(onLine, opts);
    stream.setEncoding("utf-8");
    stream.on("data", (chunk: string) => splitter.push(chunk));
    stream.on("end", () => {
      splitter.flush();
      resolve();
    });
    stream.on("error", reject);
    // follow: stream until the container terminates. log() resolves with an
    // AbortController once the request is established; we don't need it here
    // since resolution/rejection is driven by the stream's own end/error events.
    log.log(namespace, pod, container, stream, { follow: true, pretty: false }).catch(reject);
  });
}
