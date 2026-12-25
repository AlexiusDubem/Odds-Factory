# Odds Factory — WhatsApp Baileys Gateway (`apps/wa-gateway`)

Lightweight, $0/month WhatsApp bot using `@whiskeysockets/baileys` with **UBA LEO-style numbered menus** (`Hi` -> `1..6`, `0`), forwarding all intelligence/booking requests over signed HTTPS to **Vercel** (`https://oddsfactorybetsai.vercel.app`).

---

## 1. Required Secrets & Environment Variables

### On Vercel (Project Settings -> Environment Variables)
- `WA_GATEWAY_SECRET`: Strong random secret (`openssl rand -hex 32`)

### On AWS EC2 Ubuntu VM (`~/Odds-Factory/apps/wa-gateway/.env`)
```env
VERCEL_API_BASE=https://oddsfactorybetsai.vercel.app
WA_BOT_NUMBER=2349045814444
WA_USE_PAIRING_CODE=true
WA_AUTH_DIR=/home/ubuntu/wa-auth
WA_GATEWAY_SECRET=<same-secret-as-vercel>
PORT=3010
```

### On GitHub (Repo Settings -> Secrets and variables -> Actions)
- `VPS_HOST`: Your AWS EC2 public IPv4 address
- `VPS_USER`: `ubuntu` (for Ubuntu Server AMI)
- `VPS_SSH_KEY`: Contents of your AWS `.pem` private key
- `VPS_APP_DIR`: `/home/ubuntu/Odds-Factory` (optional, defaults to `$HOME/Odds-Factory`)

---

## 2. One-Time AWS EC2 Setup (Ubuntu 22.04 / 24.04)

```bash
# 1. Install Node.js 20 LTS & PM2
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs git
sudo npm install -g pm2

# 2. Clone repo & create external auth folder (outside git!)
mkdir -p /home/ubuntu/wa-auth
git clone https://github.com/AlexiusDubem/Odds-Factory.git /home/ubuntu/Odds-Factory
cd /home/ubuntu/Odds-Factory/apps/wa-gateway
npm ci --omit=dev

# 3. Configure .env
cp .env.example .env
nano .env   # paste WA_GATEWAY_SECRET

# 4. Start with PM2 & enable auto-start on reboot
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup  # run the sudo command printed by PM2

# 5. View pairing code for 2349045814444
pm2 logs odds-factory-wa --lines 40
```

Link in WhatsApp on your dedicated SIM (`2349045814444`):
**WhatsApp -> Settings -> Linked Devices -> Link a Device -> Link with phone number instead** -> enter the 8-character pairing code printed in `pm2 logs`.

---

## 3. Session Backup & Restore

Your WhatsApp login session lives in `/home/ubuntu/wa-auth` (outside the git repo).
- **Backup:** `tar -czf wa-auth-backup.tar.gz -C /home/ubuntu wa-auth` (store safely offline, NEVER in GitHub).
- **Restore on new VM:** `tar -xzf wa-auth-backup.tar.gz -C /home/ubuntu && pm2 restart odds-factory-wa`.
