# Scope - sagemaker-dg-4000:0401-0600

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`
- Page window: `0401-0600`
- Theme pair: `security_network` + `studio_platform`
- Diagram count in band: `44`

## Lab Brief
Design a security control plane for this page range. How will you enforce least privilege, key management, and network isolation while keeping operations practical? Include an explicit studio tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0401): successfully created message and the new application appears in the list of Serverless applications. Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E2 (p.0429): Paste in the following JSON document in the Custom trust policy section and then Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E3 (p.0458): Studio Classic notebooks, you must enable the following IAM permissions. Choose the option that Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E4 (p.0486): When you are ﬁnished using Data Wrangler, we recommend that you shut down the instance it runs Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E5 (p.0515): use Hive or Presto as the query engine. The following list shows the valid JBDC URL formats Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E6 (p.0543): This section explains how to conﬁgure Route 53 resolvers inbound endpoints for your VPC. Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E7 (p.0572): missing values, invalid values, feature types, outlier counts, and more. It can also include high Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.
- E8 (p.0600): columns in your dataset. The ﬁrst principal component is the value on the axis that has the largest Source: `aws-sgmkr-ml/output/sagemaker-dg-4000/document.md`.

## Problem Model
- Current-state constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Secondary constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Scope is limited to page window `0401-0600` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-4000/images/page-0417-img-01.png` (referenced on p.0417).
- `aws-sgmkr-ml/output/sagemaker-dg-4000/images/page-0436-img-01.png` (referenced on p.0436).
