variable "region" {
  description = "AWS region of the VPC."
  type        = string
}

variable "hostname" {
  description = "Public hostname, e.g. lastlight.example.com."
  type        = string
}

variable "certificate_arn" {
  description = "ACM certificate for the hostname, in var.region."
  type        = string
}

variable "vpc_id" {
  description = "The existing VPC."
  type        = string
}

variable "public_subnet_ids" {
  description = "At least two public subnets in different AZs, for the ALB."
  type        = list(string)
}

variable "private_subnet_ids" {
  description = "Private subnets with outbound internet through NAT; the instance goes in the first."
  type        = list(string)
}

variable "overlay_repo_owner" {
  description = "GitHub owner of the overlay repository."
  type        = string
}

variable "overlay_repo_name" {
  description = "Name of the overlay repository."
  type        = string
}

