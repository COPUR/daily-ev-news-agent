# Scope - sagemaker-dg-2000:0801-1000

## Segment Definition
- Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`
- Page window: `0801-1000`
- Theme pair: `distributed_hyperpod` + `training_optimization`
- Diagram count in band: `6`

## Lab Brief
Design a distributed training strategy for this segment. How will you choose parallelism mode, validate scaling efficiency, and harden recovery for cluster failures? Include an explicit training tradeoff analysis.

## Evidence Points (Page-Cited)
- E1 (p.0801): • Add the context key in the policy to only allow AMI sharing for AMIs tagged with certain tags. Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E2 (p.0829): version of the nodes by selecting the latest the section called “SageMaker HyperPod DLAMI” based Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E3 (p.0858): If resources don’t share the same topology label, the job will be suspended. The job will be in the Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E4 (p.0886): means having the right to grant, to the maximum extent possible, whether Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E5 (p.0915): You can now launch the checkpointless training recipe using either the NeMo-style launcher or Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E6 (p.0943): from hyperpod_checkpointless_training.dataloader.mmap_data_module import MMAPDataModule Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E7 (p.0972): • trainer (pytorch_lightning.Trainer) – PyTorch Lightning trainer instance to register Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.
- E8 (p.1000): • Auto-scaling - Enable for dynamic scaling based on traﬃc Source: `aws-sgmkr-ml/output/sagemaker-dg-2000/document.md`.

## Problem Model
- Current-state constraints: `parallelism strategy`, `scaling efficiency`, `recovery design`.
- Secondary constraints: `training baselines`, `tuning strategy`, `failure detection`.
- Scope is limited to page window `0801-1000` and all cited controls are traceable to this segment.

## Diagram/Image References
- `aws-sgmkr-ml/output/sagemaker-dg-2000/images/page-0933-img-01.png` (referenced on p.0933).
- `aws-sgmkr-ml/output/sagemaker-dg-2000/images/page-0935-img-01.png` (referenced on p.0935).
