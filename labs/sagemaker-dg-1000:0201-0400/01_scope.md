# Scope - sagemaker-dg-1000:0201-0400

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`
- Page window: `0201-0400`
- Theme pair: `studio_platform` + `deployment_inference`
- Diagram count in band: `19`

## Lab Brief
Build a SageMaker Studio operating design for this page range. How will you structure domains, user profiles, spaces, and guardrails so teams can ship quickly without breaking governance? Include an explicit endpoint tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0201): sample table scrolls horizontally. Inspect the sample data to verify that all the necessary columns Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E2 (p.0229): predictions interactively. The following section describes the steps for deploying your model to a Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E3 (p.0258): Create a time-series forecasting job using the AutoML API Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E4 (p.0286): You can provide your own validation dataset and custom data split ratio, or let Autopilot split the Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E5 (p.0315): to train model candidates. By default, Autopilot pre-selects all the available algorithms for the Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E6 (p.0343): "Sid": "MarketplaceModelEndpointMutatingAPIs", Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E7 (p.0372): where each line is a dictionary. All training data must be in a single folder. The folder can include Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E8 (p.0400): do with the model, the expected types of inputs and outputs, and the data type needed for ﬁne- Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.

## Problem Model
- Current-state constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Secondary constraints: `endpoint mode selection`, `rollout safety`, `slo control`.
- Scope is limited to page window `0201-0400` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-1000/images/page-0201-img-01.png` (referenced on p.0201).
- `aws-sgmkr-ml/output/sagemaker-dg-1000/images/page-0202-img-01.png` (referenced on p.0202).
