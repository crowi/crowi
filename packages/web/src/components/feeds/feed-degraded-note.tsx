import * as m from '@paraglide/messages.js';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { describeDegradedClauses } from '@/lib/feed-definition';

/** Which of the definition's clauses the shown rows were found without. */
export function FeedDegradedNote({
  definition,
  clauses,
  roleConditionsUnavailable,
}: {
  definition: Parameters<typeof describeDegradedClauses>[0];
  clauses: readonly string[];
  roleConditionsUnavailable?: boolean;
}) {
  if (clauses.length === 0) return null;
  return (
    <Alert role="note">
      <AlertDescription>
        <p>{m['feeds.view.degraded']()}</p>
        {describeDegradedClauses(definition, clauses, roleConditionsUnavailable).map((message) => (
          <p key={message}>{message}</p>
        ))}
      </AlertDescription>
    </Alert>
  );
}
