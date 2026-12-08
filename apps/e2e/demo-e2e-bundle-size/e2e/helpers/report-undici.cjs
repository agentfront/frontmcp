// Adds whether Node's fetch implementation (undici) was loaded to the `measure` answer (#948).
const send = process.send.bind(process);
process.send = (message, ...rest) =>
  send(
    typeof message === 'object' && message !== null
      ? { ...message, undiciLoaded: process.moduleLoadList.some((name) => name.includes('undici')) }
      : message,
    ...rest,
  );
