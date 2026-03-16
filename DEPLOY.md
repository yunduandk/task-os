# Task OS 生产部署指南

## 部署到 task.aipr.online

### 1. DNS 解析配置

在腾讯云 DNS 控制台添加 A 记录：

| 主机记录 | 记录类型 | 线路类型 | 记录值 |
|---------|---------|---------|--------|
| task | A | 默认 | 你的服务器公网 IP |

### 2. 服务器准备

```bash
# SSH 登录服务器
ssh root@你的服务器IP

# 安装 Docker（如果未安装）
curl -fsSL https://get.docker.com | sh
systemctl enable docker
systemctl start docker

# 安装 Docker Compose
curl -L "https://github.com/docker/compose/releases/latest/download/docker-compose-$(uname -s)-$(uname -m)" -o /usr/local/bin/docker-compose
chmod +x /usr/local/bin/docker-compose

# 创建项目目录
mkdir -p /opt/task-os
cd /opt/task-os
```

### 3. 上传项目代码

从本地上传到服务器：

```bash
# 在本地项目目录执行
rsync -avz --exclude 'node_modules' --exclude '.git' \
  "/Users/wmz/Desktop/ssh skills/" \
  root@你的服务器IP:/opt/task-os/
```

### 4. 配置环境变量

```bash
# SSH 到服务器
cd /opt/task-os

# 创建环境变量文件
cp .env.prod.example .env.prod

# 编辑配置（修改数据库密码！）
nano .env.prod
```

修改 `.env.prod` 内容：
```
POSTGRES_PASSWORD=你的安全密码_请修改这里
```

### 5. 启动服务

```bash
cd /opt/task-os
chmod +x deploy.sh

# 首次部署（构建 + 启动）
./deploy.sh deploy

# 查看状态
./deploy.sh status

# 查看日志
./deploy.sh logs
```

### 6. 初始化数据库

首次部署需要运行迁移和种子：

```bash
# 进入 API 容器
docker compose -f docker-compose.prod.yml exec api sh

# 在容器内运行迁移
node -e "
const { Client } = require('pg');
const client = new Client({ connectionString: process.env.DATABASE_URL });
client.connect().then(() => {
  console.log('Database connected!');
  client.end();
});
"

# 退出容器
exit
```

### 7. 访问测试

- **Web UI**: http://task.aipr.online
- **API 文档**: http://task.aipr.online/docs
- **健康检查**: http://task.aipr.online/api/health

### 常用命令

```bash
# 查看服务状态
./deploy.sh status

# 查看日志
./deploy.sh logs

# 重启服务
./deploy.sh restart

# 停止服务
./deploy.sh stop

# 启动服务
./deploy.sh start
```

### 防火墙配置

确保服务器开放 80 端口：

```bash
# 腾讯云安全组规则
# 入站规则: TCP 80 允许 0.0.0.0/0
```

### 后续：配置 HTTPS

当你需要 HTTPS 时，可以使用 Certbot：

```bash
# 安装 certbot
apt update && apt install -y certbot

# 获取证书（先停止 nginx）
docker compose -f docker-compose.prod.yml stop nginx
certbot certonly --standalone -d task.aipr.online

# 证书路径
# /etc/letsencrypt/live/task.aipr.online/fullchain.pem
# /etc/letsencrypt/live/task.aipr.online/privkey.pem

# 然后更新 nginx.prod.conf 添加 SSL 配置
```

## 文件说明

| 文件 | 说明 |
|------|------|
| `docker-compose.prod.yml` | 生产环境 Docker Compose 配置 |
| `nginx.prod.conf` | Nginx 反向代理配置 |
| `apps/api/Dockerfile` | API 服务 Dockerfile |
| `apps/web/Dockerfile` | Web 前端 Dockerfile |
| `deploy.sh` | 部署脚本 |
| `.env.prod.example` | 环境变量示例 |
