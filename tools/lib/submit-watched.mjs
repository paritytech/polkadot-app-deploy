import { SUBMIT_MORTALITY } from "../../dist/mortality.js";

export function submitWatched(tx, signer, label, txOptions = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let sawInBlock = false;
    const sub = tx.createSubmitAndWatch(signer, { mortality: SUBMIT_MORTALITY, ...txOptions }).subscribe({
      next: (event) => {
        if (settled) return;
        const failed = event.ok === false || event.dispatchError;
        if (event.type === "inBestBlock") {
          sawInBlock = true;
          if (event.ok !== true && !failed) return;
          settled = true;
          try { sub.unsubscribe(); } catch {}
          if (failed) reject(new Error(`${label} dispatch error: ${event.dispatchError?.toString?.() ?? "unknown"}`));
          else resolve(event);
        } else if (event.type === "finalized") {
          settled = true;
          try { sub.unsubscribe(); } catch {}
          if (failed) reject(new Error(`${label} dispatch error: ${event.dispatchError?.toString?.() ?? "unknown"}`));
          else if (!sawInBlock && event.ok !== true) reject(new Error(`${label} finalized without a successful dispatch confirmation`));
          else resolve(event);
        }
      },
      error: (e) => {
        if (settled) return;
        settled = true;
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    });
  });
}
