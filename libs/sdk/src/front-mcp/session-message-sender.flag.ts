import type { SessionMessageSender } from '../notification/session-messages';

/** Set on a parsed config whose server's runs reach the clients of sessions held elsewhere (`createForGraph`). */
const SESSION_MESSAGE_SENDER = Symbol('sessionMessageSender');

type ConfigWithSender = { [SESSION_MESSAGE_SENDER]?: SessionMessageSender };

/** Hand what the runs of the config's server tell the clients of sessions held elsewhere to `sender`. */
export function setSessionMessageSender(config: object, sender: SessionMessageSender): void {
  (config as ConfigWithSender)[SESSION_MESSAGE_SENDER] = sender;
}

/** What reaches the sessions that a scope's server does not hold itself; undefined when nothing does. */
export function sessionMessageSenderOf(metadata: object): SessionMessageSender | undefined {
  return (metadata as ConfigWithSender)[SESSION_MESSAGE_SENDER];
}
