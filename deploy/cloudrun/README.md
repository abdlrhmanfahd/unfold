# Zero-Cost Google Cloud Run Deployment (GitHub Auto-Deploy)

Host Unfold on **Google Cloud Run** for **\$0/month** within Google Cloud's Always Free tier — with automatic re-deployment every time changes are merged to `main` on GitHub.

## Why \$0/month?

| Component | Service | Always Free Tier Limit |
| :--- | :--- | :--- |
| Web App (PHP 8.4 + WordPress) | **Cloud Run** (`us-central1`) | 2M requests/mo, 180k vCPU-s, 360k GiB-s, scales to `0` when idle |
| Database + Media + 3D World `out/` | **Cloud Storage (GCS FUSE)** (`us-central1`) + **SQLite** | **5 GB Standard Storage free** (no paid Cloud SQL instance needed) |
| GitHub Auto-Build | **Cloud Build** | 120 free build-minutes/day |

> **Important:** Set **Max instances = `1`** on Cloud Run when using SQLite on GCS FUSE so there is only one SQLite writer at a time. (If you ever upgrade to multi-instance later, set `WORDPRESS_DB_HOST`, `WORDPRESS_DB_NAME`, `WORDPRESS_DB_USER`, and `WORDPRESS_DB_PASSWORD` to any MySQL/TiDB Serverless database — no code changes required.)

---

## Step-by-Step Setup in Google Cloud Console

### 1. Create a Free-Tier Cloud Storage Bucket
1. Open **Cloud Storage → Buckets → Create**.
2. Choose a unique name (e.g. `unfold-lab-data-<your-id>`).
3. **Location type:** `Region` → **`us-central1`** *(required for Always Free 5 GB)*.
4. **Storage class:** `Standard`. Keep **Public access prevention** enabled. Click **Create**.

### 2. Create the Cloud Run Service Connected to GitHub
1. Open **Cloud Run → Deploy container → Service** (or **Create Service**).
2. Select **Continuously deploy from a repository (Source repository)** → click **Set up with Cloud Build**:
   - **Repository:** `abdlrhmanfahd/unfold`
   - **Branch:** `^main$`
   - **Build Type:** `Dockerfile`
   - **Source location:** `/deploy/cloudrun/Dockerfile`
3. **Region:** `us-central1` *(Always Free tier)*.
4. **Authentication:** **Allow unauthenticated invocations** (public website).
5. **Container(s), Volumes, Networking, Security:**
   - **Container port:** `8080`
   - **Memory:** `512 MiB` | **CPU:** `1`
   - **Minimum instances:** `0` | **Maximum instances:** `1`
   - **Volumes → Add Volume:**
     - Volume type: **Cloud Storage bucket**
     - Name: `unfold-data`
     - Bucket: `unfold-lab-data-<your-id>`
   - **Volume Mounts → Mount Volume:**
     - Volume: `unfold-data`
     - Mount path: `/mnt/unfold-data`
   - **Variables & Secrets** *(recommended)*:
     - `UNFOLD_WP_SALT_SEED` = any long random string (keeps login sessions valid across deploys)
     - `UNFOLD_DUMMY_USER` = `unfold.admin` *(highest-authority WordPress Administrator)*
     - `UNFOLD_DUMMY_EMAIL` = `dummy.admin@kau.edu.sa`
     - `UNFOLD_DUMMY_PASS` = `UnfoldAdmin#2026!` *(change anytime)*
     - Optional SMTP (for student `@kau.edu.sa` sign-up OTPs & forgot password):
       - `UNFOLD_SMTP_HOST`, `UNFOLD_SMTP_PORT`, `UNFOLD_SMTP_SECURE`, `UNFOLD_SMTP_USER`, `UNFOLD_SMTP_PASS`, `UNFOLD_SMTP_FROM`
6. Click **Create**.

Every future merge into `main` on `github.com/abdlrhmanfahd/unfold` will automatically rebuild and deploy to Cloud Run!
