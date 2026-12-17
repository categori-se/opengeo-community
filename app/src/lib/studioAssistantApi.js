/** AI uses the normal Studio session. No provider credentials are persisted here. */
export function studioAssistantApi(client, {assertScope = () => {}} = {}) {
  const call = async (path, {method = "GET", body, signal} = {}) => {
    await assertScope();
    const organization = await client.organizationProvider();
    const value = await client.request(`/assistant${path}`, {method, body, signal,
      organizationId: organization, beforeDispatch: assertScope});
    await assertScope();
    if (organization !== await client.organizationProvider()) throw new Error("Account changed. Reopen the assistant.");
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid assistant response.");
    return value;
  };
  const id = value => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new TypeError("Invalid run ID");
    return value;
  };
  return {
    connection: options => call("/connection", options),
    configure: (body, options) => call("/connection", {...options, method: "PUT", body}),
    start: (body, options) => call("/runs", {...options, method: "POST", body}),
    status: (runId, options) => call(`/runs/${id(runId)}`, options),
    cancel: (runId, options) => call(`/runs/${id(runId)}/cancel`, {...options, method: "POST"}),
    apply: (runId, version, options) => call(`/runs/${id(runId)}/apply`, {...options, method: "POST",
      body: {expected_composition_version: version ?? null}})
  };
}
