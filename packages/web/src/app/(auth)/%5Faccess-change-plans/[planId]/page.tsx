import { AccessChangePlanReview } from '@/components/page-access/access-change-plan-review';

/**
 * /_access-change-plans/{planId} — review and approval of a permission-change plan.
 *
 * The plan ID is not an approval credential: the screen reads the plan as the signed-in user and acts only on a
 * button press, so this wrapper just hands the ID over.
 */
export default async function AccessChangePlanPage({ params }: { params: Promise<{ planId: string }> }) {
  const { planId } = await params;
  return <AccessChangePlanReview planId={planId} />;
}
