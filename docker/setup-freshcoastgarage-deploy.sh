#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

if [[ $EUID != 0 ]]; then
  echo 'Run this one-time setup as root on the droplet.' >&2
  exit 1
fi

source_file="$(dirname "${BASH_SOURCE[0]}")/provision-freshcoastgarage.sh"
helper=/usr/local/sbin/freshcoastgarage-provision
policy=/etc/sudoers.d/freshcoastgarage-deploy
credentials=/etc/letsencrypt/freshcoastgarage-cloudflare.ini
commands=(check apply commit rollback)

if [[ ! -f $source_file ]]; then
  echo "Missing provisioning helper source: $source_file" >&2
  exit 1
fi

read -rp 'GitHub Actions deploy username (DEPLOY_USER): ' deploy_user </dev/tty
if [[ ! $deploy_user =~ ^[a-zA-Z_][a-zA-Z0-9_-]*$ ]] ||
    ! deploy_uid=$(id -u -- "$deploy_user" 2>/dev/null) || [[ $deploy_uid == 0 ]]; then
  echo 'Enter an existing non-root deployment account.' >&2
  exit 1
fi

policy_temp=$(mktemp /etc/sudoers.d/.freshcoastgarage-deploy.XXXXXX)
credentials_temp=
trap 'rm -f "$policy_temp"; if [[ -n $credentials_temp ]]; then rm -f "$credentials_temp"; fi' EXIT
{
  printf '%s ALL=(root) NOPASSWD: %s %s' "$deploy_user" "$helper" "${commands[0]}"
  for command in "${commands[@]:1}"; do printf ', %s %s' "$helper" "$command"; done
  printf '\n'
} >"$policy_temp"
chmod 0440 "$policy_temp"
visudo -cf "$policy_temp"

if [[ -e $policy || -L $policy ]]; then
  if [[ -L $policy ]] || ! cmp -s "$policy_temp" "$policy"; then
    echo "Existing sudoers file differs at $policy. Review it before changing deploy accounts." >&2
    exit 1
  fi
fi

if [[ -e $credentials || -L $credentials ]]; then
  /bin/bash "$source_file" check
else
  install -d -m 0755 /etc/letsencrypt
  read -rsp 'Cloudflare DNS API token (input hidden): ' token </dev/tty
  printf '\n' >&2
  if [[ ! $token =~ ^[A-Za-z0-9_-]+$ ]]; then
    echo 'Enter a valid Cloudflare API token.' >&2
    exit 1
  fi
  credentials_temp=$(mktemp /etc/letsencrypt/.freshcoastgarage-cloudflare.XXXXXX)
  printf 'dns_cloudflare_api_token = %s\n' "$token" >"$credentials_temp"
  unset token
  mv -T "$credentials_temp" "$credentials"
  credentials_temp=
fi

install -o root -g root -m 0755 "$source_file" "$helper"
if [[ ! -e $policy ]]; then mv -T "$policy_temp" "$policy"; fi
visudo -c
for command in "${commands[@]}"; do
  runuser -u "$deploy_user" -- sudo -n -l "$helper" "$command" >/dev/null
done
runuser -u "$deploy_user" -- sudo -n "$helper" check

echo 'Provisioning preflight passed. Rerun the failed GitHub Actions deploy job or push to main.'
