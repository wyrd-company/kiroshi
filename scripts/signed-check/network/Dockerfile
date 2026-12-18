# The packet filter helper of the signed Desktop check's repeated-stall part. The check runs it in
# the Desktop container's network namespace, with only the NET_ADMIN capability, to block one
# Desktop session's connections to the service while other sessions keep theirs. Nothing else in
# the check gets that capability.
#
#   docker build -t <network image> scripts/signed-check/network
FROM alpine:3@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc
RUN apk add --no-cache iptables
