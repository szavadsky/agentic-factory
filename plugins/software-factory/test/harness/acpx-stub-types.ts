/** One acpx invocation: its argv and the prompt text it read on stdin. */
export interface AcpxInvocation {
  args: string[];
  prompt?: string;
}
