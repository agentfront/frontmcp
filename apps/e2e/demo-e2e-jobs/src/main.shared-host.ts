/**
 * The durable jobs server on a platform whose machines all have one host name and give the server one process id, such
 * as a serverless one: it is `JOBS_PROCESS_ID` here.
 */
Object.defineProperty(process, 'pid', { value: Number(process.env['JOBS_PROCESS_ID']) });

export { default } from './main.durable';
