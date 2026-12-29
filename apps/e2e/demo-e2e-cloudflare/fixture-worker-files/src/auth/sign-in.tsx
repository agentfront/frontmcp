import { useAuthFlow } from '@frontmcp/ui/auth';

export default function SignIn() {
  const { clientName, submitFinish } = useAuthFlow();
  return <button onClick={() => submitFinish({})}>Sign {clientName} in to the shop</button>;
}
