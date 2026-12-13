# PC release preflight

Run this command from an already-running EP-Production guest as the regular ep-prod account, after the read-only probe has been reviewed for that target. It measures readiness for a release before maintenance starts.

The [published app image preflight workflow](../../.github/workflows/release-preflight.yml) uploads the candidate receipt and prints its SHA-256 in the run summary. Select an approved run for the intended candidate and current deployed image. Download the receipt artifact from that exact run and pass the checksum from the reviewed summary. Use the last verified app and database container IDs, the Windows volume confirmed to back the guest registration, and the reviewed import capacity floors for that release.

    /usr/bin/python3 -ISB scripts/pc-release/preflight.py \
      --receipt release-preflight-receipt.json --receipt-sha256 "$RECEIPT_SHA256" \
      --app-container "$APP_CONTAINER_ID" --database-container "$DATABASE_CONTAINER_ID" \
      --windows-volume "$WSL_BACKING_VOLUME_MOUNT" \
      --minimum-free-bytes "$MINIMUM_FREE_BYTES" --minimum-linux-inodes "$MINIMUM_LINUX_INODES"

The JSON result binds the observation to one guest boot, the pinned rootless Docker engine, and both container generations. It reports candidate image cache availability, free space on both filesystems, and the exact migrations that are still pending. An absent candidate can pass planning and returns `candidateImport=required`.

The result describes current readiness. Recheck capacity before importing or taking the backup. A later deployment must obtain the release approval, preserve queued work, prove the hold and drain, and verify the protected backup and isolated restore before applying any migrations or replacing the app.
