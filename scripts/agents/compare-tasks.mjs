// Compare sanitized measurements in memory. No receipts, prompts or paths in the output.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const fields = ['durationMs', 'input_tokens', 'output_tokens', 'reviewFindings', 'repairCount'];

export function compare({ baseline, candidate }) {
  for (const key of ['classId', 'checkId']) {
    if (typeof baseline?.[key] !== 'string' || !baseline[key].trim() || baseline[key] !== candidate?.[key]) {
      throw new Error(`Expected matching ${key}`);
    }
  }
  const results = {};
  for (const field of fields) {
    const [before, after] = [baseline[field] ?? null, candidate[field] ?? null];
    for (const value of [before, after]) {
      if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
        throw new Error(`Invalid measurement for ${field}`);
      }
    }
    results[field] = { before, after, change: before === null || after === null ? null : after - before };
  }
  return results;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(compare(JSON.parse(readFileSync(0, 'utf8'))), null, 2));
  } catch {
    console.error('Provide a baseline and candidate with matching classId and checkId and nonnegative integer or null metrics.');
    process.exitCode = 1;
  }
}
