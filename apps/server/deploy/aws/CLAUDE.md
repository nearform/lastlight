# deploy/aws — agent guide

Terraform for running Last Light on one EC2 instance behind an ALB, plus templates for the overlay repository that deploys it. The human guide, with the full variable reference and the setup steps, is [`README.md`](./README.md); read it before answering a configuration question. This file is what you need to change or configure the module **safely**.

It is a reference deployment, not a product: users copy an example into their own infrastructure repository and pin the module by git tag. Nothing in this directory runs in Last Light's own CI except the checks below, and nothing here is in the npm tarball's code path (it ships under `deploy/` as plain files).

## File map

```
terraform/modules/lastlight-ec2/
  versions.tf        terraform >= 1.11, aws ~> 6.0 (+ the aws.us_east_1 alias), random
  variables.tf       every input; descriptions are the reference text the README mirrors
  network.tf         the optional VPC (var.vpc == null): 2 AZs, public + private, 1 NAT
                     → locals vpc_id / public_subnet_ids / private_subnet_ids used everywhere
  main.tf            instance SG, instance role (SSM only), AMI lookup, data volume, instance,
                     volume attachment
  alb.tf             ALB certificate (+ validation), ALB SG, ALB, target group, listeners,
                     root redirect + the CloudFront-only forward rule
  edge.tf            optional CloudFront (+ us-east-1 cert), the origin-verify secret,
                     Route 53 alias records
  deploy.tf          GitHub OIDC provider (create or look up), SSM deploy document, deploy role
  monitoring.tf      four alarms from one map (down, 5xx, system-check → recover,
                     instance-check → reboot)
  backup.tf          vault, plan, role, selection of the data volume
  outputs.tf
  user-data.sh.tftpl first-boot host prep: data volume + bind mounts, swap, Docker, Node 22,
                     service user. Does NOT install Last Light.
  tests/module.tftest.hcl   terraform test against mock providers
terraform/examples/{basic,existing-vpc}/   root modules users copy
terraform/.tflint.hcl
overlay/             templates for the user's overlay repo / host: deploy.yml (GitHub Actions),
                     docker-compose.override.yml, ci-deploy.sh, ssh-proxy.sh
```

## Invariants — do not break these

1. **The data volume survives everything.** `aws_ebs_volume.data` has `lifecycle { prevent_destroy = true }`. It holds the database, transcripts, the overlay and its secrets, every docker volume. Never remove `prevent_destroy`, never make the volume's arguments depend on something that changes casually (an attribute change that forces replacement would be a data-loss plan that `prevent_destroy` turns into an error, which is the point).
2. **The instance is not replaced by accident.** `aws_instance.this` has `ignore_changes = [ami, user_data]`: the AMI comes from a moving SSM parameter, and the template will be edited. Keep both in the list. Replacement is the deliberate `-replace` procedure in the README. Don't add arguments that force replacement on ordinary edits.
3. **User data is idempotent and never formats a volume that has a filesystem.** `mkfs` only runs when `blkid` finds nothing. A replaced instance re-runs the script against a populated volume; every step must tolerate that (check-then-act, `grep -q … || echo >> fstab`). Bash `${…}` must be written `$${…}` in the `.tftpl`; only the three template variables (`data_volume_serial`, `swap_gb`, `service_user`) are interpolated.
4. **No public IP, no port 22.** `associate_public_ip_address = false`; the instance SG admits only the ALB SG on `var.port`. Access is SSM Session Manager. Never add an ingress rule from a CIDR to the instance.
5. **IMDSv2 required, hop limit 1.** Containers (sandboxes run agent-written code) must not reach instance credentials. Don't raise the hop limit — the instance role is SSM-only, but the principle stands, and the docker bridge is the one extra hop that the limit blocks.
6. **The deploy role is scoped to one document on one instance.** `ssm:SendCommand` on exactly `[document ARN, instance ARN]`, read-only result APIs on `*`, trust on one repo's one environment (`aud` = `sts.amazonaws.com`, `sub` = …`:environment:<env>`, the immutable-id repo subject unless `subject = "name"`). Never widen it to `AWS-RunShellScript`, a wildcard instance, a branch-based subject, or `StringLike` with a `*`. The document's command is fixed; its one parameter is constrained by `allowedValues`.
7. **Behind CloudFront, only CloudFront reaches the ALB.** Ingress from the `com.amazonaws.global.cloudfront.origin-facing` prefix list only, the HTTPS listener's default action is a 403, and only the rule requiring the `X-Origin-Verify` secret forwards. Keep all three together.
8. **Secrets never enter Terraform.** Last Light's secrets live in `instance/secrets/.env` on the host. Don't add variables for the GitHub App key, webhook secret, model keys or admin password, and don't template them into user data (user data is readable by anyone with `ec2:DescribeInstanceAttribute`). The only generated secret is the origin-verify header (`random_password`), which lives in state by necessity.
9. **No organisation-specific values.** No account ids, profiles, hostnames, org names or ARNs from a real deployment, in code, examples, tests or docs. Tests use `123456789012` and `example.com`.

## Answering common configuration asks

- **Use an existing VPC** → set `vpc = { vpc_id, public_subnet_ids (≥2, different AZs, IGW route), private_subnet_ids (NAT egress) }`. See `examples/existing-vpc`. The instance + data volume land in the first private subnet's AZ (`data.aws_subnet.instance`).
- **Bring my own certificate / no Route 53** → `certificate_arn` (same region as the ALB), `zone_id = null`, then a CNAME (or alias) from the hostname to the `dns_target` output. With CloudFront also `cloudfront.certificate_arn` (must be **us-east-1**).
- **Turn on CloudFront** → `cloudfront = { enabled = true }`. Needs `zone_id` or `cloudfront.certificate_arn`. Note it removes the port-80 listener and the CIDR ingress (`alb_ingress_cidrs` is ignored).
- **Alarm notifications** → `alarm_topic_arn` (an SNS topic they own; the module doesn't create topics or subscriptions).
- **Bigger / smaller box** → `instance_type` (stop/start in place, same volumes). Guidance in README → Sizing: each sandbox can take 8 GB; `r7i.xlarge` (32 GB) for heavy review fan-out. x86_64 only — a Graviton type would break the amd64 user data and AMI.
- **More disk** → raise `data_volume_gb`, apply, then `sudo resize2fs /dev/disk/by-label/lastlight-data` on the host. Shrinking is not possible.
- **Change the port** → `port`, AND the host side of the agent mapping in the overlay's `docker-compose.override.yml` (`"<port>:8644"`) must match. Both or neither.
- **Deploy from GitHub** → `deploy = { github = { owner, owner_id, repo, repo_id } }` (ids from `gh api repos/<owner>/<repo> --jq '.owner.id, .id'`); then the overlay repo needs immutable OIDC subjects on, the `production` environment and the four `AWS_*` variables (README step 4). First deployment in an account without a GitHub OIDC provider → `create_github_oidc_provider = true`.
- **Repo can't enable immutable OIDC subjects** → `deploy.github.subject = "name"` trusts the mutable name-based subject (README → Immutable subjects). It is an opt-in; the default stays the immutable-id subject, and the module refuses to plan without both ids.
- **Two deployments in one account** → different `name`; only one of them (or neither) may set `create_github_oidc_provider = true`.
- **Custom deploy command** → `deploy.command` (runs as root via SSM; `{{ mode }}` is the parameter) and `deploy.modes`. Keep `modes` a short fixed list.

When a request needs a new input: add it to `variables.tf` with a description that says when to change it, add a row to the README's configuration reference in the right group, and add or extend a `run` in `tests/module.tftest.hcl`.

## Validate every change

From `apps/server/deploy/aws/terraform`:

```bash
terraform fmt -check -recursive
(cd modules/lastlight-ec2 && terraform init -backend=false && terraform test)
(cd examples/basic && terraform init -backend=false && terraform validate)
(cd examples/existing-vpc && terraform init -backend=false && terraform validate)
tflint --init && tflint --recursive --config "$PWD/.tflint.hcl"
shellcheck ../overlay/*.sh
```

The module declares `required_version >= 1.11` and CI validates the examples on 1.11.4, so don't use newer language features (and remember 1.11's `||`/`&&` do not short-circuit: guard a null with `x == null ? true : …`, never `x == null || …`). `terraform test` runs on 1.16: 1.11 refuses to tear down the mocked `prevent_destroy` volume. `terraform validate` in the module directory itself fails ("Provider configuration not present") because the module declares `configuration_aliases`; validate through the examples. The tests use `command = apply` against mock providers: mocks only fill computed values on apply, and the AWS provider validates ARN-typed arguments even under a mock, which is why the mock blocks give ARN-shaped defaults — add one when a new resource's ARN feeds another resource. Set-typed blocks (`condition`, `rule`, …) can't be indexed in assertions; use a `for` expression. To lint the user data, render it (`templatefile(...)` in `terraform console` from an example directory) and shellcheck the output. CI (`.github/workflows/aws-terraform.yml`) runs all of this when the directory changes.

There is no live-AWS test. A change that affects real behaviour (user data, IAM, listener rules) should be called out as unverified against AWS in the PR.

## Never

- Run `terraform apply` against a real deployment from a laptop without a reviewed plan (`plan -out`, read it, apply that file). Look specifically for `destroy`/`replace` on `aws_instance.this` or `aws_ebs_volume.data`.
- Remove `prevent_destroy`, or the `ignore_changes` entries, to "make an apply go through". Stop and ask.
- Put secrets in tfvars, variables, user data, outputs or the examples.
- Widen the deploy role, open port 22, attach a public IP or raise the IMDS hop limit.
- Copy values from a real deployment (account ids, SSO profile names, hostnames) into this directory.
- Let the overlay templates drift from the CLI: `ci-deploy.sh` calls `lastlight server update` flags that live in `packages/cli/src/cli-server.ts`; check them when changing either.
