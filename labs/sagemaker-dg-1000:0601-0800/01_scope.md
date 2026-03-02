# Scope - sagemaker-dg-1000:0601-0800

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`
- Page window: `0601-0800`
- Theme pair: `studio_platform` + `security_network`
- Diagram count in band: `7`

## Lab Brief
Build a SageMaker Studio operating design for this page range. How will you structure domains, user profiles, spaces, and guardrails so teams can ship quickly without breaking governance? Include an explicit iam tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0601): deleted one, detach the image, then delete the temporary image. Use the following instructions Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E2 (p.0629): in the domain. In Studio, each space gets its own Amazon Elastic Block Store (Amazon EBS) volume. Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E3 (p.0658): code consoles) into panels of tabs that you can resize or subdivide. Drag a tab to the center of a tab Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E4 (p.0686): browser. For instructions on uploading a notebook to the ﬁle browser, see Upload Files to Amazon Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E5 (p.0715): General purpose Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E6 (p.0743): Data Science 2.0 Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E7 (p.0772): • Image version: An image version of a SageMaker image represents a Docker image and is stored Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.
- E8 (p.0800): of lifecycle conﬁgurations attached, you must pass all lifecycle conﬁgurations as part of the list. If a Source: `aws-sgmkr-ml/output/sagemaker-dg-1000/document.md`.

## Problem Model
- Current-state constraints: `studio tenancy`, `workspace model`, `access boundaries`.
- Secondary constraints: `iam least privilege`, `vpc isolation`, `kms`, `access review`.
- Scope is limited to page window `0601-0800` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-1000/images/page-0653-img-01.png` (referenced on p.0653).
- `aws-sgmkr-ml/output/sagemaker-dg-1000/images/page-0674-img-01.png` (referenced on p.0674).
