# GA Portfolio Projects Setup Guide

## What this setup is

This setup hosts multiple portfolio apps on one AWS EC2 Ubuntu server.

Each app runs on its own local port.
Nginx looks at the domain name and sends the request to the correct app.
Systemd keeps the apps running in the background.
IONOS DNS sends the project subdomains to the EC2 public IP.

So the flow is:

Browser → domain/subdomain → EC2 public IP → Nginx → local app port → app

---

## AWS services being used

### EC2

This is the actual Linux server.
It runs:

* the apps
* Nginx
* systemd services

### Security Group

This is the firewall for the EC2 instance.
It should allow:

* port 80 for HTTP
* port 443 for HTTPS

It should **not** expose app ports like 3000 to 3006 publicly.
Those should stay internal only.

### Public IPv4 or Elastic IP

This is the public address your domain points to.
IONOS sends traffic here.

### DNS at IONOS

IONOS holds the domain and DNS records.
Subdomains like `quotes.projects.christianvieuxdev.com` point to the EC2 public IP.

---

## How the whole thing works

### App layer

Each project runs on its own port.
Example:

* recipes frontend → 3000
* quotes api → 3001
* quotes frontend → 3002
* chapterlist api → 3003
* chapterlist frontend → 3004
* file sharing api → 3005
* file sharing frontend → 3006

### systemd layer

Each app becomes a Linux service.
That means:

* it runs in the background
* it restarts if it crashes
* it can start automatically on reboot

### Nginx layer

Nginx reads the hostname and forwards traffic to the matching local app port.

Example:

* `quotes-api.projects.christianvieuxdev.com` → `127.0.0.1:3001`
* `quotes.projects.christianvieuxdev.com` → `127.0.0.1:3002`

### DNS layer

IONOS points:

* `projects` → EC2 public IP
* `*.projects` → EC2 public IP

That makes all project subdomains reach the same EC2 box.
Then Nginx handles the final routing.

---

## Folder structure

```text
GA_Portfolio_Projects_Setup/
  apps/
    chapterlist-frontend/
    Famous-Quotes/
    file-sharing-api/
    file-sharing-frontend/
    GA_Project_2_Recipe/
    unit-4-collaboration-project-BackEnd/
  config/
    famous-quotes-api.conf
    famous-quotes-frontend.conf
    recipe-app.conf
    chapterlist-api.conf
    chapterlist-frontend.conf
    file-sharing-api.conf
    file-sharing-frontend.conf
  env/
    chapterlist-api.env
    chapterlist-frontend.env
    famous-quotes-api.env
    famous-quotes-frontend.env
    file-sharing-api.env
    file-sharing-frontend.env
    recipe-app.env
  nginx/
    sites-available/
      chapterlist-api.conf
      chapterlist-frontend.conf
      famous-quotes-api.conf
      famous-quotes-frontend.conf
      file-sharing-api.conf
      file-sharing-frontend.conf
      recipe-app.conf
    snippets/
      proxy-common.conf
  scripts/
    chapterlist-api-setup.sh
    deploy-app.sh
    file-sharing-api-setup.sh
    file-sharing-frontend-setup.sh
    install-deps.sh
    install-nginx-site.sh
  systemd/
    SERVICE_TEMPLATE.service
```

---

## What each folder does

### `apps/`

This is where the actual project repos live after deployment.

### `config/`

These are deploy config files.
Each one tells the deploy script:

* repo URL
* branch
* app folder
* env file
* setup script
* start command
* service name
* port

### `env/`

These are the app env files used during deployment.
These are copied into the real app folders.

### `nginx/sites-available/`

These are the Nginx site files.
Each file maps one hostname to one app port.

### `nginx/snippets/`

This holds reusable Nginx pieces.
`proxy-common.conf` is shared by all proxy site files.

### `scripts/`

These are the automation scripts.
They are the main engine of the setup.

### `systemd/`

This holds the reusable systemd service template.
The deploy script fills it with app values and installs the real service.

---

## Main scripts

### `deploy-app.sh`

This script:

* reads one config file
* clones or updates the repo
* copies the env file
* runs the app setup script
* builds the systemd service
* installs the service
* reloads systemd
* enables the service
* restarts the service

Usage:

```bash
bash ./scripts/deploy-app.sh config/famous-quotes-api.conf
```

### `install-nginx-site.sh`

This script:

* links one Nginx site file into `/etc/nginx/conf.d/`
* tests the Nginx config
* reloads Nginx

Usage:

```bash
bash ./scripts/install-nginx-site.sh famous-quotes-api.conf
```

---

## Deploy order

Run from the project root:

```bash
cd ~/GA_Portfolio_Projects_Setup
```

### Deploy apps

```bash
bash ./scripts/deploy-app.sh config/famous-quotes-api.conf
bash ./scripts/deploy-app.sh config/famous-quotes-frontend.conf
bash ./scripts/deploy-app.sh config/recipe-app.conf
bash ./scripts/deploy-app.sh config/chapterlist-api.conf
bash ./scripts/deploy-app.sh config/chapterlist-frontend.conf
bash ./scripts/deploy-app.sh config/file-sharing-api.conf
bash ./scripts/deploy-app.sh config/file-sharing-frontend.conf
```

### Install Nginx sites

```bash
bash ./scripts/install-nginx-site.sh famous-quotes-api.conf
bash ./scripts/install-nginx-site.sh famous-quotes-frontend.conf
bash ./scripts/install-nginx-site.sh recipe-app.conf
bash ./scripts/install-nginx-site.sh chapterlist-api.conf
bash ./scripts/install-nginx-site.sh chapterlist-frontend.conf
bash ./scripts/install-nginx-site.sh file-sharing-api.conf
bash ./scripts/install-nginx-site.sh file-sharing-frontend.conf
```

### Final Nginx check

```bash
sudo nginx -t
sudo systemctl reload nginx
```

---

## Service checks

### Check one service

```bash
sudo systemctl status famous-quotes-api.service
```

### Start one service

```bash
sudo systemctl start famous-quotes-api
```

### Stop one service

```bash
sudo systemctl stop famous-quotes-api
```

### Restart one service

```bash
sudo systemctl restart famous-quotes-api
```

### Enable service on reboot

```bash
sudo systemctl enable famous-quotes-api
```

### Disable service on reboot

```bash
sudo systemctl disable famous-quotes-api
```

### View recent logs

```bash
sudo journalctl -u famous-quotes-api.service -n 50 --no-pager
```

### Follow logs live

```bash
sudo journalctl -u famous-quotes-api.service -f
```

---

## Local port checks

### Test apps directly

```bash
curl http://127.0.0.1:3000/
curl http://127.0.0.1:3001/
curl http://127.0.0.1:3002/
curl http://127.0.0.1:3003/
curl http://127.0.0.1:3004/
curl http://127.0.0.1:3005/
curl http://127.0.0.1:3006/
```

If the app responds at the port, the app is alive.
If the app does not respond, fix the app first before blaming Nginx.

---

## Nginx hostname checks

Use Host headers to test routing from inside the server.

```bash
curl -H "Host: quotes-api.projects.christianvieuxdev.com" http://127.0.0.1
curl -H "Host: quotes.projects.christianvieuxdev.com" http://127.0.0.1
curl -H "Host: recipes.projects.christianvieuxdev.com" http://127.0.0.1
curl -H "Host: reading-api.projects.christianvieuxdev.com" http://127.0.0.1
curl -H "Host: reading.projects.christianvieuxdev.com" http://127.0.0.1
curl -H "Host: files-api.projects.christianvieuxdev.com" http://127.0.0.1
curl -H "Host: files.projects.christianvieuxdev.com" http://127.0.0.1
```

If this works, Nginx routing works.

---

## Browser testing

Browser testing only works when all of these are true:

* the app is running
* Nginx is routing correctly
* IONOS DNS points to the EC2 public IP
* the EC2 security group allows port 80

Example browser URLs:

* `http://quotes.projects.christianvieuxdev.com`
* `http://quotes-api.projects.christianvieuxdev.com`
* `http://recipes.projects.christianvieuxdev.com/home`
* `http://files.projects.christianvieuxdev.com`

Use `http` first.
Do not use `https` until SSL is set up.

---

## IONOS DNS setup

Current pattern:

* `projects` → EC2 public IP
* `*.projects` → EC2 public IP

This sends all project subdomains to the same EC2 server.
Then Nginx decides which local port gets the request.

Example:

* browser opens `quotes.projects.christianvieuxdev.com`
* DNS resolves it to the EC2 public IP
* request reaches the EC2 instance
* Nginx sees the hostname
* Nginx forwards to `127.0.0.1:3002`
* frontend responds

---

## Common debugging flow

When something does not work, debug in this order.

### 1. Is the app running?

```bash
sudo systemctl status <service-name>.service
```

### 2. Does the app respond on its port?

```bash
curl http://127.0.0.1:<port>/
```

### 3. Does Nginx route correctly?

```bash
curl -H "Host: your-subdomain.projects.christianvieuxdev.com" http://127.0.0.1
```

### 4. Is Nginx config valid?

```bash
sudo nginx -t
```

### 5. Is Nginx running?

```bash
sudo systemctl status nginx
```

### 6. Check app logs

```bash
sudo journalctl -u <service-name>.service -n 50 --no-pager
```

### 7. Check Nginx logs

```bash
sudo tail -n 50 /var/log/nginx/error.log
sudo tail -n 50 /var/log/nginx/access.log
```

### 8. Check DNS

On your own machine:

```bash
ping quotes.projects.christianvieuxdev.com
```

If it resolves to the EC2 public IP, DNS is probably okay.

---

## Common problems and what they mean

### `Welcome to nginx!`

Nginx is running, but your custom site is not catching the request.
Usually this means:

* wrong hostname
* broken or missing site file
* default site is catching the request
* custom config was not installed

### `Cannot GET /`

Usually this means the request reached the backend app, but that app does not define a route for `/`.
That is often a good sign for an API.

### `Connection timed out`

Usually this means one of these:

* DNS not pointed correctly
* port 80 blocked in security group
* Nginx not running
* request never reached the server

### `502 Bad Gateway`

Nginx reached the server block, but the app on the target port is dead or unreachable.
Check the app service first.

### Python venv errors

If you see errors like:

* `No module named django`
* `env/bin/activate: No such file or directory`

that usually means the virtual environment is missing or broken.
Delete the broken `env` folder, recreate the venv, reinstall requirements, and restart the service.

### Broken Nginx include path

If Nginx complains it cannot open `proxy-common.conf`, the include path is wrong.
This usually happens when the repo folder name changed.
A more stable long term fix is to store shared snippets in `/etc/nginx/snippets/`.

---

## CloudFront setup

CloudFront is optional in this setup.
The apps can work without it.
But if you want AWS to handle the public HTTPS layer cleanly, CloudFront sits in front of the EC2 server.

Flow with CloudFront:

Browser → CloudFront → EC2 public IP → Nginx → local app port → app

### What CloudFront does

* gives one AWS managed public front door
* works with an ACM certificate for HTTPS
* can cache static content
* hides the EC2 public IP from normal users

### What CloudFront does not do

* it does not replace systemd
* it does not replace the apps
* it does not replace Nginx port routing on this setup

Nginx is still the thing that maps each hostname to the correct local app port.

### CloudFront pieces used

#### ACM certificate

For CloudFront, the ACM certificate must be requested in **us-east-1**. ([docs.aws.amazon.com](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html?utm_source=chatgpt.com))

#### Alternate domain names

Your distribution should include the hostnames you want to use, like:

* `quotes.projects.christianvieuxdev.com`
* `quotes-api.projects.christianvieuxdev.com`
* `recipes.projects.christianvieuxdev.com`
* `reading.projects.christianvieuxdev.com`
* `reading-api.projects.christianvieuxdev.com`
* `files.projects.christianvieuxdev.com`
* `files-api.projects.christianvieuxdev.com`

CloudFront uses these alternate domain names together with the certificate for HTTPS. ([docs.aws.amazon.com](https://docs.aws.amazon.com/ko_kr/cloudfront/latest/APIReference/API_ViewerCertificate.html?utm_source=chatgpt.com))

#### Origin

The origin is your EC2 server.
Since EC2 is a custom origin, CloudFront can forward requests to it using HTTP only, HTTPS only, or match viewer. AWS documents this through the **Origin Protocol Policy** for custom origins. ([docs.aws.amazon.com](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-https-cloudfront-to-custom-origin.html?utm_source=chatgpt.com))

### Recommended CloudFront settings for this setup

#### Viewer protocol policy

Use:

* **Redirect HTTP to HTTPS**

That forces browser traffic to use HTTPS at the CloudFront layer.

#### Origin protocol policy

For the current simple setup, use:

* **HTTP Only**

Reason:

* your EC2 Nginx setup is already working over HTTP
* this keeps origin setup simple while CloudFront handles public HTTPS

Later, if you want full HTTPS between CloudFront and Nginx too, then install a valid origin certificate and switch the origin policy accordingly. AWS documents that HTTPS to custom origins requires the correct origin protocol policy and a certificate on the origin. ([docs.aws.amazon.com](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/using-https-cloudfront-to-custom-origin.html?utm_source=chatgpt.com))

#### Allowed methods

Use the normal setting that allows the app methods you need.
For APIs, make sure the distribution allows the HTTP methods your backend uses.

#### Cache behavior

For APIs, caching should usually be off or very limited unless you explicitly want it.
For frontends and static assets, caching is more useful.

### DNS with CloudFront

#### If staying on IONOS DNS

Keep your domain at IONOS.
Point the project subdomains or wildcard to the CloudFront distribution domain instead of directly to the EC2 IP.

#### If moving the project subdomain to Route 53 later

You can delegate just the `projects.christianvieuxdev.com` subdomain to Route 53 and create alias records to the CloudFront distribution.
Route 53 alias records support CloudFront targets. ([docs.aws.amazon.com](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-choosing-alias-non-alias.html?utm_source=chatgpt.com))

### CloudFront setup order

1. make sure apps work locally by port
2. make sure Nginx routes correctly by hostname
3. request ACM certificate in us-east-1
4. create CloudFront distribution
5. add all alternate domain names
6. attach the ACM certificate
7. set EC2 as the custom origin
8. set viewer protocol policy to redirect HTTP to HTTPS
9. point DNS to CloudFront
10. test browser access over HTTPS

### Easy mental model

Without CloudFront:

Browser → EC2 IP → Nginx → app

With CloudFront:

Browser → CloudFront HTTPS layer → EC2 origin → Nginx → app

CloudFront adds the public HTTPS and CDN layer.
Nginx still handles app routing.

---

## App settings and env rules

These settings are what make the apps talk to each other correctly.

### Frontend settings

Frontends usually need the API URL.

Example idea:

* quotes frontend needs `VITE_API_URL`
* file sharing frontend needs its backend URL
* chapterlist frontend needs its backend URL

Frontend env values get baked in during build.
That means when the frontend env changes, you must rebuild and redeploy that frontend.

### Backend settings

Backends usually need things like:

* `PORT`
* database connection strings
* session secret
* allowed origins
* AWS credentials or service names
* S3 bucket name
* DynamoDB table name

### Quotes backend settings example

The quotes API uses app settings like:

* `PORT`
* `MONGODB_URI`
* `SESSION_SECRET`
* `ALLOWED_ORIGINS`

### Chapterlist backend settings example

The chapterlist backend uses Django env values and its local database or other app configuration values.

### File sharing backend settings example

The file sharing API uses AWS-related settings like:

* `AWS_ACCESS_KEY_ID`
* `AWS_SECRET_ACCESS_KEY`
* `AWS_REGION`
* `S3_BUCKET_NAME`
* `DYNAMODB_TABLE_NAME`
* `FILE_EXPIRATION_IN_MINUTES`

### Allowed origins rule

If a frontend calls a backend from the browser, the backend must allow that frontend domain.

Example:

* `quotes.projects.christianvieuxdev.com` must be allowed by the quotes API
* `files.projects.christianvieuxdev.com` must be allowed by the file sharing API

### Simple settings rule

When the domain changes:

1. update backend allowed origins
2. update frontend API URL
3. redeploy backend if needed
4. rebuild and redeploy frontend

---

## HTTPS plan

Right now the setup should be tested over `http` first.
Once everything works over `http`, then add SSL.

### Current simple SSL approach

Use Certbot with Nginx.

Example:

```bash
sudo certbot --nginx \
  -d files.projects.christianvieuxdev.com \
  -d files-api.projects.christianvieuxdev.com \
  -d recipes.projects.christianvieuxdev.com \
  -d recipes-api.projects.christianvieuxdev.com \
  -d quotes.projects.christianvieuxdev.com \
  -d quotes-api.projects.christianvieuxdev.com \
  -d reading.projects.christianvieuxdev.com \
  -d reading-api.projects.christianvieuxdev.com
```

Then test renewal:

```bash
sudo certbot renew --dry-run
```

### AWS managed HTTPS approach

Use CloudFront with ACM in us-east-1 and point DNS at the distribution instead of directly at the EC2 IP. CloudFront supports alternate domain names with an ACM certificate from us-east-1. ([docs.aws.amazon.com](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cnames-and-https-requirements.html?utm_source=chatgpt.com))

---

## Easy mental model

### DNS

DNS decides **which server or front door** gets the request.

### CloudFront

CloudFront is the public HTTPS and CDN layer.

### Nginx

Nginx decides **which app** gets the request.

### systemd

systemd keeps the app alive.

### EC2

EC2 is the box everything runs on.

---

## Quick command cheat sheet

### Deploy one app

```bash
bash ./scripts/deploy-app.sh config/famous-quotes-api.conf
```

### Check one service

```bash
sudo systemctl status famous-quotes-api.service
```

### Restart one service

```bash
sudo systemctl restart famous-quotes-api
```

### Check one app directly by port

```bash
curl http://127.0.0.1:3001/
```

### Install one Nginx site

```bash
bash ./scripts/install-nginx-site.sh famous-quotes-api.conf
```

### Test Nginx

```bash
sudo nginx -t
```

### Reload Nginx

```bash
sudo systemctl reload nginx
```

### Test hostname routing locally

```bash
curl -H "Host: quotes-api.projects.christianvieuxdev.com" http://127.0.0.1
```

### View service logs

```bash
sudo journalctl -u famous-quotes-api.service -n 50 --no-pager
```

### View Nginx error log

```bash
sudo tail -n 50 /var/log/nginx/error.log
```

---

## Final rule

When something breaks, do **not** debug everything at once.
Always go in this order:

1. app service
2. local app port
3. nginx routing
4. DNS or CloudFront
5. browser

That order saves a lot of pain.
