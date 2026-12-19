# Last Light on AWS (Terraform)

A Terraform module that runs Last Light on one EC2 instance in a private subnet, behind its own Application Load Balancer, with push-to-deploy from your overlay repository through GitHub OIDC and SSM. It is a starting point: copy an example into your own infrastructure repository, set the variables, and adapt what you need.

```
                    ┌──────────── VPC (new, or yours) ─────────────────────────────┐
 GitHub webhooks    │  public subnets (2 AZs)        private subnet                 │
 Slack events  ───▶ │  ALB :443 (ACM) ──────────────▶ EC2 :3001 ─▶ agent (compose)  │
 browsers           │  :80 → 301 :443                  │  docker sandboxes          │
 (optional          │                                  │                            │
  CloudFront ──▶)   │  NAT gateway ◀───────────────────┘  outbound: model providers,│
                    │                                     GitHub, registries        │
                    └───────────────────────────────────────────────────────────────┘
 GitHub Actions (overlay repo) ──OIDC──▶ deploy role ──ssm:SendCommand──▶ ~/ci-deploy.sh
 you ──SSM Session Manager (shell or SSH)──▶ instance        (no public IP, no port 22)
```

**What it creates**

- **Network** (unless you bring a VPC): a VPC with a public and a private subnet in each of two availability zones, an internet gateway and one NAT gateway.
- **An ALB** with an ACM certificate on 443, HTTP 80 redirected to HTTPS, an optional 302 from `/` to `/admin/`, and a target group health-checking `/health`.
- **One EC2 instance** (Ubuntu 24.04, amd64): no public IP, IMDSv2 only with a hop limit of 1, encrypted gp3 root volume, termination protection and detailed monitoring. Its role allows Session Manager and nothing else.
- **A separate encrypted gp3 data volume** holding `/var/lib/docker`, `/var/lib/containerd` and `/home`. It outlives the instance and has `prevent_destroy` set.
- **First-boot user data** that mounts the data volume, adds swap, installs Docker CE, Node 22 and the service user. It does not install Last Light; that is `lastlight server setup` (step 5).
- **Optional CloudFront** in front of the ALB. Only CloudFront can reach the ALB then, and only with a secret header.
- **Route 53 records and certificate validation**, when you give a hosted zone.
- **A deploy role and SSM document** (when `deploy` is set). The overlay repository's workflow can run one fixed command on this one instance, and nothing else.
- **CloudWatch alarms**: site down, 5xx, and the EC2 status checks. A failed system check recovers the instance and a failed instance check reboots it.
- **AWS Backup** of the data volume: daily, kept 14 days.

**Rough cost** (eu-west-1, on demand, before tax and data transfer):

| Item | Monthly |
|---|---|
| `m7i.xlarge` instance | about $165 (`r7i.xlarge`: about $215) |
| NAT gateway | about $35, plus $0.048/GB processed |
| ALB | about $20, plus LCUs |
| 40 GB root and 150 GB data volume, gp3 | about $16 |
| Backups (incremental snapshots) | a few dollars |

That comes to roughly **$240–300 a month**, most of it the instance; a Savings Plan or reserved instance cuts that part by about a third to a half. The model providers' bills are separate and usually larger. With your own VPC you skip the NAT gateway line, if the VPC already has one.

## Configuration reference

Every input of `terraform/modules/lastlight-ec2`. Only `hostname` is required; everything else has a default.

### Required

| Variable | Default | What it is |
|---|---|---|
| `hostname` | none | The public hostname, e.g. `lastlight.example.com`. The GitHub App's webhook URL and the dashboard live here. |

You also pass two AWS providers to the module: the default one, plus `aws.us_east_1`. The second is used only to create a CloudFront certificate, but Terraform needs it passed either way (see the examples).

### Networking

| Variable | Default | When to change it |
|---|---|---|
| `vpc` | `null`: create a VPC | Set `{ vpc_id, public_subnet_ids, private_subnet_ids }` to use an existing VPC. You need two or more public subnets in different AZs with an internet gateway route (for the ALB), and private subnets with outbound internet through NAT. The instance goes in the first private subnet. |
| `vpc_cidr` | `10.40.0.0/16` | Only for a new VPC, if it would overlap a network you peer with. The subnets are `/24`s carved from it. |
| `availability_zones` | the region's first two | Only for a new VPC, to pin the AZs (exactly two), e.g. when an instance type is missing from one of them. |
| `name` | `lastlight` | A prefix for every resource name. Change it to run two deployments (e.g. staging and production) in one account. Up to 28 characters, lowercase. |

### Ingress and TLS

| Variable | Default | When to change it |
|---|---|---|
| `zone_id` | `null` | A Route 53 hosted zone that holds the hostname. With it, the module DNS-validates the certificates it creates and writes the A (and, behind CloudFront, AAAA) alias records. Without it, pass `certificate_arn` and point your DNS at the `dns_target` output yourself. |
| `certificate_arn` | `null`: create one | An existing ACM certificate in the ALB's region that covers the hostname. Needed when there is no `zone_id`. |
| `alb_ingress_cidrs` | `["0.0.0.0/0"]` | Narrow who can reach the ALB. GitHub's webhooks must still get in: if you restrict it, include GitHub's `hooks` ranges (`https://api.github.com/meta`) and Slack's, or webhooks stop arriving. Ignored behind CloudFront. |
| `alb_idle_timeout` | `300` | Seconds an idle connection stays open. The dashboard streams live updates over long-lived connections; keep it well above 60. |
| `root_redirect_path` | `/admin/` | Where a bare `/` goes. `null` sends `/` to the instance. |
| `cloudfront` | `{ enabled = false }` | `enabled = true` puts CloudFront in front: HTTP/3, IPv6, edge TLS, and an ALB that only CloudFront can reach. `certificate_arn` takes a **us-east-1** certificate (else one is created; needs `zone_id`); `price_class` defaults to `PriceClass_100`; `origin_read_timeout` defaults to 60 s. Nothing is cached. |

### Instance and storage

| Variable | Default | When to change it |
|---|---|---|
| `instance_type` | `m7i.xlarge` (4 vCPU, 16 GB) | See [Sizing](#sizing). x86_64 only. |
| `data_volume_gb` | `150` | Images (about 3 GB a release, two kept), sandbox workspaces, docker volumes and the database. Increase it in place; ext4 is grown with `resize2fs` on the host afterwards. |
| `root_volume_gb` | `40` | The OS and the swap file. Rarely needs changing. |
| `swap_gb` | `8` | Swap on the root volume, a cushion against out-of-memory kills during a burst. `0` for none. |
| `service_user` | `lastlight` | The OS user that owns the checkout and runs the CLI. Must match the overlay's `ci-deploy.sh` location and your SSH config. |
| `port` | `3001` | The port the ALB reaches on the instance. It must match the host side of the agent's port mapping in the overlay's `docker-compose.override.yml` (`"3001:8644"`). |
| `health_path` | `/health` | What the ALB health check requests. It must answer 200 without signing in. |
| `disable_api_termination` | `true` | Termination protection. Set `false` and apply before you replace or destroy the instance. |

### Deploys

| Variable | Default | When to change it |
|---|---|---|
| `deploy` | `null`: no deploy role | Set `github = { owner, owner_id, repo, repo_id }` for the overlay repository, to create the SSM document and the OIDC role its workflow assumes. `environment` (default `production`) is the GitHub environment the role trusts. `owner_id` and `repo_id` are required for the default immutable-id subject; `subject = "name"` opts in to the name-based subject instead (below). `command` replaces the default `sudo -u <service_user> -H /home/<service_user>/ci-deploy.sh {{ mode }}`; `modes` (default `["fast", "full"]`) lists the allowed modes. |
| `create_github_oidc_provider` | `false` | An AWS account has at most one GitHub Actions OIDC provider (`token.actions.githubusercontent.com`). The default looks the existing one up and fails if there is none. Set `true` in an account that has none. The safe default means a second deployment can't fight the first over a shared provider. |

**Immutable subjects.** By default the role trusts `repo:<owner>@<owner_id>/<repo>@<repo_id>:environment:<env>`, GitHub's immutable-id subject, so `owner_id` and `repo_id` are required (`gh api repos/<owner>/<repo> --jq '.owner.id, .id'`). That subject survives a rename, and whoever takes over a deleted or renamed `<owner>/<repo>` can't reproduce it. GitHub only sends that form once the repository's OIDC subject claim uses immutable ids (*Settings → Actions → OIDC*, or the `actions/oidc/customization/sub` API). Turn that on before applying, or the deploy fails with "Not authorized to perform sts:AssumeRoleWithWebIdentity". If the repository can't turn it on, set `subject = "name"` to trust `repo:<owner>/<repo>:environment:<env>`, the subject GitHub sends unless told otherwise. That subject follows the repository's name, so whoever takes over the name could deploy; prefer the immutable form.

### Monitoring and backup

| Variable | Default | When to change it |
|---|---|---|
| `alarm_topic_arn` | `null` | An SNS topic the alarms notify (and notify again when they clear). Without it the alarms still recover or reboot the instance, but tell nobody. |
| `backup` | `{ enabled = true, schedule = "cron(0 3 * * ? *)", retention_days = 14 }` | AWS Backup of the data volume. Change the schedule (a cron expression in UTC) or retention, or `enabled = false` if your organisation backs up by tag elsewhere. |

### Outputs

`url`, `instance_id`, `data_volume_id`, `dns_target` (point your DNS here when the module doesn't manage it), `alb_dns_name`, `cloudfront_distribution_id`, `vpc_id`, `nat_public_ip` (the instance's outbound IP, for allowlists), `instance_security_group_id`, `deploy` (`role_arn`, `document`, `instance_id`, `region`, the overlay repository's variables) and `alarm_arns`.

## Setup, step by step

### Prerequisites

- An AWS account, and credentials that can create VPC, EC2, ELB, ACM, IAM, SSM, CloudWatch, Backup and (if used) Route 53 and CloudFront resources.
- Terraform 1.11 or newer, the AWS CLI and the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html).
- A hostname you control. A Route 53 hosted zone makes it hands-off; otherwise an ACM certificate you have validated yourself.
- A [GitHub App](https://lastlight.dev/docs/github-app) for Last Light and a model provider API key (the same as any Last Light install).
- A private **overlay repository** for this deployment (`lastlight server setup` can create one; see [the overlay docs](https://lastlight.dev/docs/configuration)).

### 1. Somewhere to keep the state

Use a remote backend, not a laptop. For example, an S3 bucket with versioning and encryption on, and the backend block in `examples/basic/main.tf` uncommented (`use_lockfile = true` locks through S3 itself; no DynamoDB table needed with Terraform 1.11+).

### 2. Configure

Copy `terraform/examples/basic` (new VPC, Route 53) or `terraform/examples/existing-vpc` (your VPC, your certificate, your DNS) into your infrastructure repository. Point the module `source` at a released tag:

```hcl
source = "git::https://github.com/nearform/lastlight.git//apps/server/deploy/aws/terraform/modules/lastlight-ec2?ref=vX.Y.Z"
```

Then `cp terraform.tfvars.example terraform.tfvars` and fill it in. Nothing secret goes in tfvars: Last Light's secrets live only on the host.

### 3. Apply

```bash
terraform init
terraform plan -out=tfplan     # read it
terraform apply tfplan
```

Certificate validation takes a few minutes. The ALB reports the target unhealthy until step 5 is done, and the `down` alarm fires until then; that is expected.

### 4. Wire up the overlay repository

1. Copy `overlay/.github/workflows/deploy.yml` and `overlay/docker-compose.override.yml` into the overlay repository's root. Keep the override's port in step with `port`.
2. In its `config.yaml`, use the docker sandbox backend. Ordinary EC2 instances have no `/dev/kvm`, which the default backend (gondolin) needs:
   ```yaml
   sandbox:
     backend: docker
   ```
3. *Settings → Actions → OIDC*: make the repository's OIDC subject claim use immutable ids (see **Immutable subjects** above), unless you set `deploy.github.subject = "name"`.
4. *Settings → Environments*: create `production` (or whatever `deploy.github.environment` says). Add required reviewers if deploys should wait for an approval.
5. *Settings → Secrets and variables → Actions → Variables*: add `AWS_DEPLOY_ROLE_ARN`, `AWS_DEPLOY_DOCUMENT`, `AWS_DEPLOY_INSTANCE` and `AWS_REGION` from `terraform output deploy` (the basic example prints them as `overlay_repo_variables`). These are not secrets: without a token from that repository's environment, the role can't be assumed.

### 5. First-time host setup

Open a shell on the instance through Session Manager:

```bash
aws ssm start-session --target "$(terraform output -raw instance_id)"
sudo cloud-init status --wait     # the user data takes a few minutes on first boot
sudo -iu lastlight                # the service user
```

Or set up SSH over SSM with `overlay/ssh-proxy.sh` (instructions in its header) and `ssh lastlight-aws`.

As the service user:

```bash
npm install -g lastlight                    # the CLI, into ~/.npm-global (already on PATH)
lastlight server setup                      # clone core, clone your overlay into ~/lastlight/instance,
                                            # write instance/secrets/.env (App id + key, webhook secret,
                                            # model key, admin password), pull the images, start
install -m 0755 ~/lastlight/apps/server/deploy/aws/overlay/ci-deploy.sh ~/ci-deploy.sh
```

If the wizard asks for a domain (it configures Caddy), give the hostname; the overlay's override disables Caddy anyway, because the ALB terminates TLS. Make sure the overlay repository already has the `docker-compose.override.yml` from step 4 before running setup, so the agent is published on the ALB's port from the start. When it finishes, `curl -s localhost:3001/health` should answer, the ALB target turns healthy within a minute, and `https://<hostname>/admin/` serves the dashboard. Set the GitHub App's webhook URL to `https://<hostname>/webhooks/github`.

`ci-deploy.sh` is copied from the core checkout once, by you: the deploy role can run it but never change it. Re-copy it if a release changes the template.

### 6. Deploys

Push to the overlay repository's `main`. Its workflow assumes the deploy role and runs the SSM document, which runs `~/ci-deploy.sh` as the service user:

- **fast** (any change to `config.yaml`, prompts, workflows, skills or the compose override): `lastlight server update --no-core --no-build`, which checks and moves the overlay, then restarts the agent. Seconds.
- **full** (the push changed a `version:` line in `config.yaml`, i.e. `deploy.version`, or a manual run with *full* ticked): installs that `lastlight` CLI version, then a full `lastlight server update`, which pulls the release's images and recreates the stack. A few minutes.

`server update` checks the new overlay commit in a staged copy before anything live changes; a failed check changes nothing and fails the workflow run. The output of every run is in the workflow log and in *Systems Manager → Run Command → Command history*.

## Operating it

- **Shell**: `aws ssm start-session --target <instance_id>`, then `sudo -iu lastlight`. `lastlight server status`, `lastlight server logs agent --follow`.
- **Secrets**: `~/lastlight/instance/secrets/.env` on the host, never in git or Terraform. After adding or changing a value, `lastlight server restart agent`; after removing one, `lastlight server start agent` (a recreate).
- **Disk**: `df -h /srv/data`. To grow it, raise `data_volume_gb`, apply, then `sudo resize2fs /dev/disk/by-label/lastlight-data`.
- **Restoring**: to get back a few files, restore a recovery point from the backup vault to a new volume, attach it to the instance by hand, mount it read-only and copy what you need. Replacing the whole data volume with a restored one means bringing it under Terraform's management (`terraform state rm` the old `aws_ebs_volume.data`, `terraform import` the restored one) and replacing the instance, because the user data finds the volume by its id. Plan that carefully; it is not a routine operation.

### Replacing the instance

The AMI and the user data are ignored after creation, so a newer Ubuntu image or an edited template never replaces the instance by surprise. To move to a new AMI or a changed template on purpose:

1. Set `disable_api_termination = false` and apply.
2. `terraform apply -replace=module.lastlight.aws_instance.this`.
3. Set `disable_api_termination = true` again and apply.

The data volume detaches from the old instance and attaches to the new one, and the user data keeps its contents: the service user's home, the checkout, the overlay and its secrets, and every docker image and volume come back. Run `lastlight server start` as the service user once the user data has finished. The instance id changes, so update `AWS_DEPLOY_INSTANCE` on the overlay repository (`terraform output deploy`).

Changing `instance_type` stops and starts the same instance in place, with the same volumes.

## Sizing

Each sandboxed run is a container capped at 8 GB (`SANDBOX_MEMORY_LIMIT`), and up to `concurrency.maxWorkflows` runs (default 4) execute at once. PR review's analysis fans out further: up to `review.siteConcurrency` (default 6 on docker) investigators run in one review. Next to them sit the agent, the egress sidecars and the page cache.

- **`m7i.xlarge` (4 vCPU, 16 GB)**, the default: a few repositories, mostly triage, light reviews, one build at a time.
- **`r7i.xlarge` (4 vCPU, 32 GB)**: busy repositories with several concurrent PR reviews, or the review analysis pipeline on. This is what a heavily used deployment runs.
- **`m7i.2xlarge` / `r7i.2xlarge`**: many repositories or repositories with heavy test suites (each run builds and tests in its sandbox, so CPU matters as much as memory).

Too little memory shows up as sandboxes killed for running out of memory, and in the worst case an instance that stops answering until the instance-check alarm reboots it. Lower `concurrency.maxWorkflows` or `SANDBOX_MEMORY_LIMIT`, or move up a size; changing `instance_type` is a stop and start.

## Security notes

- **No inbound path except the ALB.** No public IP, no port 22, and the instance's security group admits only the ALB, on one port. People get in through Session Manager, which IAM governs and CloudTrail logs.
- **Containers can't use the instance role.** IMDSv2 with a hop limit of 1 means a request from a container (one more network hop) never gets a token. The role itself only allows Session Manager.
- **The deploy role can deploy and nothing else.** It may run one SSM document, on one instance, with a mode from a fixed list; the command it runs lives on the host and the role can't change it. The role trusts one repository's one environment.
- **Sandboxes are isolated from the host's network.** Last Light's own egress firewall (default-deny, the docker backend's sidecars) applies on top; see the [sandbox docs](https://lastlight.dev/docs/production).
- **Put it in its own account or VPC** if you can. Last Light runs code the agent writes; the sandboxes are strong but young, and this host should reach nothing internal it does not need.
- **Secrets never enter Terraform.** Not in tfvars and not in state. The App key, webhook secret, model keys and admin password live in `instance/secrets/` on the data volume, which is encrypted.

## Files

```
apps/server/deploy/aws/
├── README.md                     this guide
├── CLAUDE.md                     guide for coding agents changing this module
├── terraform/
│   ├── .tflint.hcl
│   ├── modules/lastlight-ec2/    the module (network, alb, edge, main, deploy, monitoring,
│   │   │                         backup, user-data.sh.tftpl)
│   │   └── tests/                terraform test, against a mocked AWS provider
│   └── examples/
│       ├── basic/                new VPC, Route 53, deploy role
│       └── existing-vpc/         your VPC, certificate and DNS
└── overlay/                      templates for the overlay repository and the host
    ├── .github/workflows/deploy.yml
    ├── docker-compose.override.yml
    ├── ci-deploy.sh              the deploy command (installed in the service user's home)
    └── ssh-proxy.sh              SSH over Session Manager
```

Checks (CI, `.github/workflows/aws-terraform.yml`, runs them when this directory changes). The module works with Terraform 1.11 and newer; `terraform test` needs a recent one (CI uses 1.16):

```bash
cd apps/server/deploy/aws/terraform
terraform fmt -check -recursive
(cd modules/lastlight-ec2 && terraform init -backend=false && terraform test)
(cd examples/basic && terraform init -backend=false && terraform validate)
(cd examples/existing-vpc && terraform init -backend=false && terraform validate)
tflint --init && tflint --recursive --config "$PWD/.tflint.hcl"
```
