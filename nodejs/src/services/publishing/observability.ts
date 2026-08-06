type PublishingLogAttributes = {
  pipelineRunId: string;
  errorType: string;
};

export function logPublishingShadowObservationFailure(attributes: PublishingLogAttributes): void {
  console.warn(JSON.stringify({ domain: "publishing", ...attributes, msg: "editorial_harness_shadow_observation_failed" }));
}
