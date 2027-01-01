#!/usr/bin/env bash
# Delete old versions of the published chart and images. Run by
# .github/workflows/cleanup-packages.yml.
#
# Kept: every chart of the main channel, and every develop chart that is among
# the newest 50 or younger than 90 days. Then every image that a kept chart
# names, and every image younger than 90 days. Any error stops the script before
# it deletes an image it could not account for.
#
# DRY_RUN=true only lists. Needs gh, helm and yq, logged in to both.
set -euo pipefail

ORG=pixel-agents-hq
CHART=charts/pixel-index
KEEP=50
cutoff=$(date -u -d '90 days ago' +%FT%TZ)

versions() { # package; prints: id, digest, creation time, tags
  gh api --paginate "orgs/$ORG/packages/container/${1//\//%2F}/versions?per_page=100" \
    --jq '.[] | [.id, .name, .created_at, (.metadata.container.tags | join(","))] | @tsv'
}

delete() { # package, id, description
  echo "delete $1 $3"
  if [ "${DRY_RUN:-}" != true ]; then
    gh api -X DELETE "orgs/$ORG/packages/container/${1//\//%2F}/versions/$2"
  fi
}

charts=$(versions "$CHART" | sort -t$'\t' -k3,3r)
develop=0
kept_digests=
old_charts=()
while IFS=$'\t' read -r id _ created tag; do
  if [[ $tag =~ ^0\.1\.0-develop\.[0-9]+$ ]]; then
    develop=$((develop + 1))
    if [ "$develop" -gt "$KEEP" ] && [[ $created < $cutoff ]]; then
      old_charts+=("$id $tag")
      continue
    fi
  fi
  digests=$(helm show values "oci://ghcr.io/$ORG/$CHART" --version "$tag" | yq -e '.images[].digest')
  kept_digests+=$digests$'\n'
done <<< "$charts"

# Charts first: an image must outlive every chart that names it.
for chart in "${old_charts[@]}"; do
  delete "$CHART" "${chart%% *}" "${chart#* }"
done

for component in api renderer web; do
  images=$(versions "pixel-index-$component")
  while IFS=$'\t' read -r id digest created tags; do
    if [[ $created < $cutoff ]] && ! grep -qxF "$digest" <<< "$kept_digests"; then
      delete "pixel-index-$component" "$id" "$digest ($tags)"
    fi
  done <<< "$images"
done
