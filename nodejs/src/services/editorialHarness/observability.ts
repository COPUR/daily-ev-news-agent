type EditorialHarnessLogAttributes = {
  pipelineRunId: string;
  articleId: string;
  errorType: string;
};

export function logEditorialHarnessShadowFailure(attributes: EditorialHarnessLogAttributes): void {
  console.warn(JSON.stringify({ domain: "editorial_harness", ...attributes, msg: "editorial_harness_shadow_task_failed" }));
}

export function logEditorialHarnessCircuitOpen(attributes: {
  pipelineRunId: string;
  provider: string;
  cooldownUntil: string;
}): void {
  console.warn(JSON.stringify({ domain: "editorial_harness", ...attributes, msg: "editorial_harness_circuit_open" }));
}

export function logEditorialHarnessSecretFailure(attributes: {
  pipelineRunId: string;
  provider: string;
  errorCode: string;
}): void {
  console.warn(JSON.stringify({ domain: "editorial_harness", ...attributes, msg: "editorial_harness_secret_acquisition_failed" }));
}
