// Facet visibility and browser visibility are independent. Keep the view mounted
// while releasing optional browser work; durable jobs have their own lifetime.
export function retainedViewActivity(surface, {suspend, resume}) {
  const document = surface.ownerDocument;
  let areaVisible = !surface.hidden, disposed = false;
  let active = areaVisible && document.visibilityState !== 'hidden';
  const reconcile = () => {
    const next = !disposed && areaVisible && document.visibilityState !== 'hidden';
    if (next === active) return;
    active = next;
    if (active) resume(); else suspend();
  };
  const visibility = () => reconcile();
  document.addEventListener('visibilitychange', visibility);
  return {
    get active() {return active;},
    suspend() {areaVisible = false; reconcile();},
    resume() {areaVisible = true; reconcile();},
    dispose() {
      disposed = true;
      document.removeEventListener('visibilitychange', visibility);
      reconcile();
    }
  };
}
