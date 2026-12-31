/** How a public log names a failed private test: by a hash of its file's content, which only a reader of the file can make. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function specId(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 12);
}

/** `<id of the file> test 3, 7` for each failed file of a Jest result; a file that could not be loaded has no test. */
export function failedSpecIds(testResults = []) {
  return testResults
    .filter(({ status }) => status === 'failed')
    .map(({ name, assertionResults = [] }) => {
      const places = assertionResults.flatMap(({ status }, index) => (status === 'failed' ? [index + 1] : []));
      return places.length > 0 ? `${specId(name)} test ${places.join(', ')}` : specId(name);
    });
}
