# Scope - sagemaker-dg-1000:0801-1000

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`
- Page window: `0801-1000`
- Theme pair: `studio_platform` + `security_network`
- Diagram count in band: `15`

## Lab Brief
Build a SageMaker Studio operating design for this page range. How will you structure domains, user profiles, spaces, and guardrails so teams can ship quickly without breaking governance? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0801): and Studio Classic to create resources but does not allow tagging, "AccessDenied" errors can Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E2 (p.0829): This tutorial requires a SageMaker AI domain. For more information, see Amazon SageMaker AI Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E3 (p.0858): • Receive troubleshooting assistance to debug and resolve errors encountered while running code. Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E4 (p.0886): and Studio Classic to create resources but does not allow tagging, "AccessDenied" errors can Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E5 (p.0915): you to leverage the latest versions of Jupyter notebooks, JupyterLab, and other ML libraries. For Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E6 (p.0943): SageMaker AI to give users access to external resources. Specify a name for the repository as the Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E7 (p.0972): To use the default kernel, in the Select Kernel dialog box, choose Select. Otherwise, to select a Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E8 (p.1000): • (Optional) Kendra access – This permission grants you access to the document querying feature, Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.

## Problem Model
- Current-state constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0801-1000` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-1000/images/page-0853-img-01.png` (referenced on p.0853).
- `aws-sgmkr-ml/output/sagemaker-dg-1000/images/page-0889-img-01.png` (referenced on p.0889).
