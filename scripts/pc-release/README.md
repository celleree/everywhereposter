# PC release preflight

## Collect the receipt on the Ubuntu release coordinator

The [published image workflow](../../.github/workflows/release-preflight.yml) writes the same receipt checksum to the run summary and the verifier log. Use the trusted release record for the selected run ID, attempt, workflow commit on main and the four dispatch inputs. The inputs JSON must contain exactly `candidate_sha`, `candidate_digest`, `previous_sha` and `previous_image_id`. Keep the authenticated GitHub CLI and the private evidence directory on the coordinator.

    /usr/bin/python3 -ISB scripts/pc-release/fetch_receipt.py \
      --run "$RUN_ID" --attempt "$ATTEMPT" --workflow-sha "$WORKFLOW_SHA" \
      --inputs "$RELEASE/inputs.json" --output "$RELEASE/verified"

The helper reads GitHub without dispatching a workflow. It verifies the exact successful run and attempt, upload ID and ZIP digest, single receipt file, checksum and all four pins. It checks the run again before creating a new private directory. On exit zero, retain `evidence.json` with the release record and pass its `receiptSHA256` and the verified `release-preflight-receipt.json` to the reviewed guest procedure. Never reuse partial output after a failure.

For old runs that only printed the checksum in the summary, supply the independently reviewed value via `--summary-sha256`. Never derive this input from the downloaded file or the ZIP digest. Missing or conflicting evidence stops automatic verification. A receipt cannot authorize deployment.

## Inspect the running guest

Run this command from an already-running EP-Production guest as the regular ep-prod account, after the read-only probe has been reviewed for that target. It measures readiness for a release before maintenance starts.

Use the last verified app and database container IDs, the Windows volume confirmed to back the guest registration, and the reviewed import capacity floors for that release.

    /usr/bin/python3 -ISB scripts/pc-release/preflight.py \
      --receipt release-preflight-receipt.json --receipt-sha256 "$RECEIPT_SHA256" \
      --app-container "$APP_CONTAINER_ID" --database-container "$DATABASE_CONTAINER_ID" \
      --windows-volume "$WSL_BACKING_VOLUME_MOUNT" \
      --minimum-free-bytes "$MINIMUM_FREE_BYTES" --minimum-linux-inodes "$MINIMUM_LINUX_INODES"

The JSON result binds the observation to one guest boot, the pinned rootless Docker engine, and both container generations. It reports candidate image cache availability, free space on both filesystems, and the exact migrations that are still pending. An absent candidate can pass planning and returns `candidateImport=required`.

The result describes current readiness. Recheck capacity before importing or taking the backup. A later deployment must obtain the release approval, preserve queued work, prove the hold and drain, and verify the protected backup and isolated restore before applying any migrations or replacing the app.
