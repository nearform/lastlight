/**
 * What a rejected durable gate says, on every surface. A rejection ends the
 * run (every port's gate fails it), and not every gated run is a build.
 */
export function rejectionNotice(sender: string, workflowName: string, reason?: string): string {
  return `Rejected by ${sender}. \`${workflowName}\` stopped.${reason ? ` Reason: ${reason}` : ""}`;
}
