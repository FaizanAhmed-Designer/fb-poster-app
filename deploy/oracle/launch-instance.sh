#!/usr/bin/env bash
# Launch the Always Free A1 instance, retrying until OCI has host capacity.
#
# "Out of host capacity" for VM.Standard.A1.Flex is a supply problem, not a
# configuration mistake: Oracle's ARM hosts are exhausted in the region, so the
# console rejects the launch exactly like the API does. The only fix is to keep
# asking until a host frees up - the script below does that, rotating over the
# availability domains and over the small shape.
#
# Run it in OCI Cloud Shell (the terminal icon in the console top right), where
# the `oci` CLI is already installed and authenticated:
#
#   bash launch-instance.sh
#
# Environment overrides (all optional):
#   COMPARTMENT_ID    compartment to create in (default: root compartment)
#   DISPLAY_NAME      instance name (default: fb-poster)
#   VCN_NAME          (default: fb-poster-vcn)
#   SUBNET_NAME       (default: fb-public)
#   IMAGE_NAME        (default: Canonical Ubuntu 24.04 Minimal Image)
#   IMAGE_ID          skip the image lookup and use this OCID
#   SHAPE_OCPUS       (default: 1)
#   SHAPE_MEMORY      GB, multiple of 1 GB up to 64 (default: 6)
#   BOOT_VOLUME_GB    (default: 100)
#   SSH_KEY           public key content; or SSH_KEY_PATH=~/.ssh/id_ed25519.pub
#   RESERVED_IP=0     skip the reserved public IP and use an ephemeral one
#   MAX_MINUTES       give up after this many minutes (default: 120)
#   DRY_RUN=1         print the launch command and exit

set -euo pipefail

DISPLAY_NAME="${DISPLAY_NAME:-fb-poster}"
VCN_NAME="${VCN_NAME:-fb-poster-vcn}"
SUBNET_NAME="${SUBNET_NAME:-fb-public}"
IMAGE_NAME="${IMAGE_NAME:-Canonical Ubuntu 24.04 Minimal Image}"
SHAPE_OCPUS="${SHAPE_OCPUS:-1}"
SHAPE_MEMORY="${SHAPE_MEMORY:-6}"
BOOT_VOLUME_GB="${BOOT_VOLUME_GB:-100}"
MAX_MINUTES="${MAX_MINUTES:-120}"
RESERVED_IP="${RESERVED_IP:-1}"

log()  { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
fail() { printf '[%s] ERROR: %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }

command -v oci >/dev/null 2>&1 || fail "the OCI CLI is not on PATH (Cloud Shell has it preinstalled)"

# ---------------------------------------------------------------- lookups ---

TENANCY_ID="$(oci iam region-subscription list --query 'data[0]."tenancy-id"' --raw-output)"
[ -n "$TENANCY_ID" ] || fail "no region subscription - is this CLI authenticated?"
COMPARTMENT_ID="${COMPARTMENT_ID:-$TENANCY_ID}"

mapfile -t ADS < <(oci compute availability-domain list --compartment-id "$COMPARTMENT_ID" \
  --query 'data[].name' --raw-output | sort -u)
[ "${#ADS[@]}" -gt 0 ] || fail "no availability domain in the CLI's region (check OCI_CLI_REGION)"

VCN_ID="$(oci os vcn list --compartment-id "$COMPARTMENT_ID" \
  --query 'data[?display-name=="'"$VCN_NAME"'"].id[0]' --raw-output)"
[ -n "$VCN_ID" ] || fail "VCN '$VCN_NAME' not found; set VCN_NAME or VCN_ID"

SUBNET_ID="${SUBNET_ID:-$(oci os subnet list --compartment-id "$COMPARTMENT_ID" --query \
  'data[?display-name=="'"$SUBNET_NAME"'"].id[0]' --raw-output)}"
[ -n "$SUBNET_ID" ] || fail "subnet '$SUBNET_NAME' not found; set SUBNET_NAME"

if [ -z "${IMAGE_ID:-}" ]; then
  IMAGE_ID="$(oci compute image list --operating-system "Canonical Ubuntu"     --sort-by timeCreated --sort-order DESC     --query "data[?contains(name,'24.04') && lifecycle-state=='AVAILABLE'].id[0]"     --raw-output 2>/dev/null || true)"
fi
if [ -z "${IMAGE_ID:-}" ]; then
  fail "could not look up the image; copy its OCID from the console and export IMAGE_ID=ocid1.image..."
fi

if [ -z "${SSH_KEY:-}" ]; then
  for candidate in "${SSH_KEY_PATH:-}" "$HOME/.ssh/id_ed25519.pub" "$HOME/.ssh/id_rsa.pub"; do
    [ -n "$candidate" ] && [ -f "$candidate" ] || continue
    SSH_KEY="$(cat "$candidate")"
    break
  done
fi
[ -n "${SSH_KEY:-}" ] || fail "no SSH public key found; pass SSH_KEY_PATH= or SSH_KEY='ssh-ed25519 AAAA...'"

METADATA="$(printf '{"ssh_authorized_keys":"%s"}' "$SSH_KEY")"

log "compartment : $COMPARTMENT_ID"
log "image       : $IMAGE_ID"
log "shape       : VM.Standard.A1.Flex ($SHAPE_OCPUS OCPU / ${SHAPE_MEMORY} GB)"
log "subnet      : $SUBNET_ID"
log "ADs         : ${ADS[*]}"

# ----------------------------------------------------------------- launch ---

launch() {
  local ad="$1"
  oci compute instance launch \
    --compartment-id "$COMPARTMENT_ID" \
    --availability-domain "$ad" \
    --shape VM.Standard.A1.Flex \
    --shape-config "{\"ocpus\":$SHAPE_OCPUS,\"memoryInGBs\":$SHAPE_MEMORY}" \
    --image-id "$IMAGE_ID" \
    --boot-volume-source-details \
      "{\"sourceType\":\"image\",\"sourceId\":\"$IMAGE_ID\",\"bootVolumeSizeInGBs\":$BOOT_VOLUME_GB,\"volumeType\":\"PARAVOLUMIZED\",\"bootVolumeVpusPerGB\":10,\"encryptionInTransit\":\"Enabled\"}" \
    --create-vnic-details \
      "{\"assignPublicIp\":$([ "$RESERVED_IP" = "1" ] && echo false || echo true),\"subnetId\":\"$SUBNET_ID\",\"displayName\":\"fbposter\"}" \
    --metadata "$METADATA" \
    --display-name "$DISPLAY_NAME" \
    --wait-for-state RUNNING 2>&1
}

if [ "${DRY_RUN:-0}" = "1" ]; then
  launch "${ADS[0]}"
  exit 0
fi

# A reserved public IP is created up front: it is attached to the instance's
# primary private IP right after the launch, so the address survives the
# stop/start cycles that Always Free reclamation causes.
PUBLIC_IP_ID=""
if [ "$RESERVED_IP" = "1" ]; then
  if oci network public-ip create --help 2>&1 | grep -q -- "--lifetime"; then
    PUBLIC_IP_ID="$(oci network public-ip create --compartment-id "$COMPARTMENT_ID" \
      --display-name "${DISPLAY_NAME}-ip" --lifetime RESERVED --wait-for-state AVAILABLE \
      2>/dev/null | tr ',' '\n' | sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -1)"
  fi
  [ -n "$PUBLIC_IP_ID" ] || log "reserved IP not created yet; it can be reserved in the console later"
fi

deadline=$(( $(date +%s) + MAX_MINUTES * 60 ))
attempt=0
launched=0
while [ "$(date +%s)" -lt "$deadline" ]; do
  attempt=$(( attempt + 1 ))
  ad="${ADS[$(( (attempt - 1) % ${#ADS[@]} ))]}"
  log "attempt $attempt - launching in $ad ($SHAPE_OCPUS OCPU / ${SHAPE_MEMORY} GB)"
  out="$(launch "$ad" 2>&1)" && {
    log "launched"
    launched=1
    break
  }
  if printf '%s' "$out" | grep -qi 'out of host capacity\|insufficient capacity\|OutOfHostCapacity'; then
    sleep $(( 15 + (attempt % 4) * 15 ))
    continue
  fi
  printf '%s\n' "$out" >&2
  fail "the launch failed for a reason retrying will not fix - see the output above"
done

[ "$launched" = "1" ] || fail "gave up after $MAX_MINUTES minutes - no availability domain had capacity"

INSTANCE_ID="$(oci compute instance list --compartment-id "$COMPARTMENT_ID" \
  --display-name "$DISPLAY_NAME" --query 'data[0].id' --raw-output)"
[ -n "$INSTANCE_ID" ] || fail "the instance is not listed; check the console"
log "instance    : $INSTANCE_ID"

PRIVATE_IP_ID="$(oci compute instance list-vnics --instance-id "$INSTANCE_ID" \
  --query 'data[0]."private-ips"[0].id' --raw-output)"
if [ -n "$PUBLIC_IP_ID" ] && [ -n "$PRIVATE_IP_ID" ]; then
  if oci network public-ip update --public-ip-id "$PUBLIC_IP_ID" --private-ip-id "$PRIVATE_IP_ID" \
       --force --wait-for-state ASSIGNED >/dev/null 2>&1; then
    log "reserved public IP assigned"
  else
    log "could not assign the reserved IP automatically"
    log "console: Instance -> Attached VNICs -> IP administration -> Edit -> Public IP type -> Reserved"
  fi
fi

PUBLIC_IP="$(oci compute instance list-vnics --instance-id "$INSTANCE_ID" \
  --query 'data[0]."public-ip"[0]' --raw-output | tr -d '[:space:]')"
[ -n "$PUBLIC_IP" ] || PUBLIC_IP="(none - assign one in the console)"

log "public ip   : $PUBLIC_IP"
cat <<EOF

Next steps
  ssh ubuntu@$PUBLIC_IP
  cd /opt/fb-poster && sudo bash deploy/oracle/install.sh
  cd deploy/oracle && docker compose up -d --build
EOF
