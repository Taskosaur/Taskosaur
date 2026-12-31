# Taskosaur

<img src="https://raw.githubusercontent.com/Taskosaur/Taskosaur/main/frontend/public/taskosaur-logo.svg" alt="Taskosaur Logo" width="128">

### Open Source Project Management with Conversational AI Task Execution

### 📹 Watch Taskosaur in Action

[![Taskosaur Demo - AI Turns Simple Requests Into Complete Projects](https://img.youtube.com/vi/sv2lsteRKac/maxresdefault.jpg)](https://youtu.be/sv2lsteRKac)

*Click to watch: See how Conversational AI Task Execution works in Taskosaur*

Taskosaur is an open source project management platform with conversational AI for task execution in-app. The AI assistant handles project management tasks through natural conversation, from creating tasks to managing workflows directly within the application.

<!-- Badges -->

![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)
![TypeScript](https://img.shields.io/badge/typescript-%5E5.0.0-blue.svg)
![NestJS](https://img.shields.io/badge/nestjs-%5E11.0.0-red.svg)
![Next.js](https://img.shields.io/badge/nextjs-15.2.2-black.svg)
![PostgreSQL](https://img.shields.io/badge/postgresql-%3E%3D16-blue.svg)
![Redis](https://img.shields.io/badge/redis-%3E%3D7-red.svg)
![AI](https://img.shields.io/badge/AI-Powered-purple.svg)

Taskosaur combines traditional project management features with Conversational AI Task Execution, allowing you to manage projects through natural conversation. Instead of navigating menus and forms, you can create tasks, assign work, and manage workflows by simply describing what you need.

## Key Features

- 🤖 **Conversational AI for Task Execution** - Execute project tasks through natural conversation directly in-app
- 💬 **Natural Language Commands** - "Create sprint with high-priority bugs from last week" executes automatically
- 🏠 **Self-Hosted** - Your data stays on your infrastructure
- 💰 **Bring Your Own LLM** - Use your own API key with OpenAI, Anthropic, OpenRouter, Requesty, or local models
- 🔧 **In-App Browser Automation** - AI navigates the interface and performs actions directly within the application
- 📊 **Full Project Management** - Kanban boards, sprints, task dependencies, time tracking
- 🌐 **Open Source** - Available under Business Source License (BSL)

## Table of Contents

- [Key Features](#key-features)
- [Quick Start](#quick-start)
  - [Prerequisites](#prerequisites)
  - [Docker Setup (Recommended)](#docker-setup-recommended)
  - [Manual Setup](#manual-setup)
- [Development](#development)
- [Project Structure](#project-structure)
- [Jira & Trello Integration](#jira--trello-integration)
- [Deployment](#deployment)
- [API Documentation](#api-documentation)
- [Contributing](#contributing)
- [License](#license)
- [Support](#support)

## Quick Start

### Prerequisites

- Node.js 22+ and npm 10+
- PostgreSQL 16+ (or Docker)
- Redis 7+ (or Docker)

> [!NOTE]
> **Default Ports:** Both `docker compose -f docker-compose.dev.yml up` and `npm run dev` will automatically start the Backend on port **3000** and the Frontend on port **3001** by default. Please ensure these ports are available on your system before proceeding.

### Docker Setup (Recommended)

The fastest way to get started with Taskosaur is using Docker Compose:

1. **Clone the repository**

   ```bash
   git clone https://github.com/Taskosaur/Taskosaur.git taskosaur
   cd taskosaur
   ```

2. **Set up environment variables**
   ```bash
   cp .env.example .env
   node scripts/generate-secrets.js
   ```
   This creates the .env file used for the app, you may customize the values, if you need.
   
3. **Start with Docker Compose**

   ```bash
   docker compose -f docker-compose.dev.yml up
   ```

   This automatically:
   - ✅ Starts PostgreSQL and Redis
   - ✅ Installs all dependencies
   - ✅ Generates Prisma client
   - ✅ Runs database migrations
   - ✅ Seeds the database with sample data
   - ✅ Starts both backend and frontend (on default ports 3000 and 3001 respectively)

4. **Access the application**
   - Frontend: http://localhost:3001
   - Backend API: http://localhost:3000
   - API Documentation: http://localhost:3000/api/docs

See [DOCKER_DEV_SETUP.md](DOCKER_DEV_SETUP.md) for detailed Docker documentation.

### Manual Setup

If you prefer to run services locally:

1. **Clone the repository**

   ```bash
   git clone https://github.com/Taskosaur/Taskosaur.git taskosaur
   cd taskosaur
   ```

2. **Install dependencies**

   ```bash
   npm install
   ```

3. **Environment Setup**

   Create a `.env` file in the root directory:

   ```env
   # Database Configuration
   DATABASE_URL="postgresql://taskosaur:taskosaur@localhost:5432/taskosaur"

   # Application
   NODE_ENV=development

   # Authentication & Security
   JWT_SECRET=""          # fill all blank secrets with: npm run setup:secrets
   JWT_REFRESH_SECRET=""
   JWT_EXPIRES_IN="15m"
   JWT_REFRESH_EXPIRES_IN="7d"

   # Encryption for sensitive data
   ENCRYPTION_KEY=""

   # Redis Configuration (for Bull Queue)
   REDIS_HOST=localhost
   REDIS_PORT=6379
   REDIS_PASSWORD=

   # Email Configuration (optional, for notifications)
   SMTP_HOST=smtp.example.com
   SMTP_PORT=587
   SMTP_USER=your-email@taskosaur.com
   SMTP_PASS=your-app-password
   SMTP_FROM=noreply@taskosaur.com
   EMAIL_DOMAIN="taskosaur.com"

   # Frontend URL (for email links and CORS)
   FRONTEND_URL=http://localhost:3001
   CORS_ORIGIN="http://localhost:3001"

   # Backend API URL (for frontend to connect to backend)
   NEXT_PUBLIC_API_BASE_URL=http://localhost:3000/api

   # File Upload
   UPLOAD_DEST="./uploads"
   MAX_FILE_SIZE=10485760

   # Queue Configuration
   MAX_CONCURRENT_JOBS=5
   JOB_RETRY_ATTEMPTS=3

   # Jira Integration - SSRF allowlist
   # Comma-separated hostnames. Supports exact match or single-level wildcard (*.atlassian.net).
   # Use * to allow any host (not recommended in production).
   # Defaults to *.atlassian.net when unset.
   # JIRA_ALLOWED_HOSTS=*.atlassian.net
   # Self-hosted Jira Data Center example:
   # JIRA_ALLOWED_HOSTS=jira.mycompany.com,*.atlassian.net
   ```

4. **Setup Database**

   ```bash
   # Run database migrations
   npm run db:migrate

   # Seed the database (idempotent - safe to run multiple times)
   npm run db:seed

   # Or seed with admin user only
   npm run db:seed:admin
   ```

5. **Start the Application**

   ```bash
   # Development mode (runs both frontend and backend)
   npm run dev

   # Or start individually
   npm run dev:frontend    # Start frontend only (port 3001)
   npm run dev:backend     # Start backend only (port 3000)
   ```

6. **Access the Application**
   - Frontend: http://localhost:3001
   - Backend API: http://localhost:3000
   - API Documentation: http://localhost:3000/api/docs

## Development

### Available Commands

All commands are run from the root directory:

#### Development

```bash
npm run dev              # Start both frontend and backend concurrently
npm run dev:frontend     # Start frontend only (Next.js on port 3001)
npm run dev:backend      # Start backend only (NestJS on port 3000)
```

#### Build

```bash
npm run build            # Build all workspaces (frontend + backend)
npm run build:frontend   # Build frontend for production
npm run build:backend    # Build backend for production
npm run build:dist       # Build complete distribution package
```

#### Database Operations

All seed commands are **idempotent** and safe to run multiple times. Seeded accounts get the password in `SEED_PASSWORD`, or a random one that is printed once when they are created:

```bash
npm run db:migrate         # Run database migrations
npm run db:migrate:deploy  # Deploy migrations (production)
npm run db:reset           # Reset database (deletes all data!)
npm run db:seed            # Seed database with sample data
npm run db:seed:admin      # Seed database with admin user only
npm run db:generate        # Generate Prisma client
npm run db:studio          # Open Prisma Studio (database GUI)
npm run prisma             # Run Prisma CLI commands directly
```

#### Testing

```bash
npm run test               # Run all tests
npm run test:frontend      # Run frontend tests
npm run test:backend       # Run backend unit tests
npm run test:watch         # Run backend tests in watch mode
npm run test:cov           # Run backend tests with coverage
npm run test:e2e           # Run backend end-to-end tests
```

#### Code Quality

```bash
npm run lint               # Lint all workspaces
npm run lint:frontend      # Lint frontend code
npm run lint:backend       # Lint backend code
npm run format             # Format backend code with Prettier
```

#### Cleanup

```bash
npm run clean              # Clean all build artifacts
npm run clean:frontend     # Clean frontend build artifacts
npm run clean:backend      # Clean backend build artifacts
```

### Git Hooks

Automatic code quality checks with **Husky**:

- **Pre-commit**: Runs linters on all workspaces before each commit
- Ensures code quality and consistency
- Bypass with `--no-verify` (emergencies only)

```bash
git commit -m "feat: add feature"  # Runs checks automatically
```

## Project Structure

```
taskosaur/
├── backend/                # NestJS Backend (Port 3000)
│   ├── src/
│   │   ├── modules/       # Feature modules
│   │   ├── common/        # Shared utilities
│   │   ├── config/        # Configuration
│   │   └── gateway/       # WebSocket gateway
│   ├── prisma/            # Database schema and migrations
│   ├── public/            # Static files
│   └── uploads/           # File uploads
├── frontend/              # Next.js Frontend (Port 3001)
│   ├── src/
│   │   ├── app/          # App Router pages
│   │   ├── components/   # React components
│   │   ├── contexts/     # React contexts
│   │   ├── hooks/        # Custom hooks
│   │   ├── lib/          # Utilities
│   │   └── types/        # TypeScript types
│   └── public/           # Static assets
├── docker/               # Docker configuration
│   └── entrypoint-dev.sh # Development entrypoint script
├── scripts/              # Build and utility scripts
├── .env.example          # Environment variables template
├── docker-compose.dev.yml # Docker Compose for development
└── package.json          # Root package configuration
```

## Conversational AI Task Execution Setup

### Enable Conversational AI Task Execution in 3 Steps:

1. **Open AI Assistant Settings**

   ```
   User menu (top-right avatar) → Profile → AI Settings button → AI Assistant Settings
   ```

2. **Add Your LLM API Key**

   - Toggle "Enable AI Chat" to ON
   - Add your API key from any compatible provider:
     - **OpenRouter** (100+ models, free options): `https://openrouter.ai/api/v1`
     - **Requesty** (OpenAI compatible router): `https://router.requesty.ai/v1` (EU: `https://router.eu.requesty.ai/v1`)
     - **OpenAI** (GPT models): `https://api.openai.com/v1`
     - **Anthropic** (Claude models): `https://api.anthropic.com/v1`
     - **Ollama** (self-hosted): `http://192.168.1.10:11434`
     - **OpenAI-compatible** (llama.cpp, vLLM, LM Studio): `http://192.168.1.10:8080/v1`. Choose "OpenAI-compatible" as the provider. The API key is optional
   - Use **Test Connection**, then save. The chat icon appears in the header straight away

   A model server on `localhost` or a private address has to be allowed by whoever runs Taskosaur, by setting `AI_ALLOW_PRIVATE_ENDPOINTS=true` and listing the host in `AI_ALLOWED_HOSTS`. It is off by default because any signed-in user can edit their own AI settings.

3. **Start Managing with AI**
   - Open the AI chat panel (sparkles icon)
   - Type: _"Create a new project called Website Redesign with 5 tasks"_
   - The AI executes the workflow automatically

### How Conversational AI Task Execution Works

Taskosaur's Conversational AI Task Execution features conversational AI for task execution in-app, performing actions directly instead of just providing suggestions:

- **In-App Conversational Execution** - Chat naturally with AI to execute tasks directly within the application
- **Direct Browser Automation** - AI navigates your interface and clicks buttons in real-time
- **Complex Workflow Execution** - Multi-step operations handled seamlessly through conversation
- **Context-Aware Actions** - Understands your current project/workspace context
- **Natural Language Interface** - No commands to memorize, just speak naturally

**Example Conversational AI Task Execution Commands:**

```
"Set up a new marketing workspace with Q1 campaign project"
"Move all high-priority bugs to in-progress and assign to John"
"Create a sprint with tasks from last week's backlog"
"Generate a report of Sarah's completed tasks this month"
"Set up automated workflow: when task is marked done, create review subtask"
```

## Jira & Trello Integration

Taskosaur supports two connection levels for both Jira and Trello:

| Level | Scope | Required role | Use when |
|-------|-------|---------------|----------|
| **Workspace** | One Jira/Trello account linked to a whole workspace; bulk-import multiple projects/boards at once | Manager, Owner | Migrating or importing many projects |
| **Project** | One Jira project or Trello board linked directly to a single Taskosaur project | Member, Manager, Owner | Ongoing bidirectional sync for one project |

---

### Jira - Workspace Level

Connect your Jira account once at the workspace level, then browse and import any number of Jira projects as Taskosaur projects.

1. Generate an Atlassian API token at `https://id.atlassian.com/manage-profile/security/api-tokens`
2. In Taskosaur, open **Workspace Settings** → **Integrations** → **Connect Jira**
3. Provide:
   - **Jira Site URL** - e.g. `https://yourorg.atlassian.net`
   - **Email** - your Atlassian account email
   - **API Token** - the token generated above
4. Once connected, use **Browse Projects** to see all accessible Jira projects, then select which ones to import
5. Use **Sync All** to trigger a manual sync across all connected projects in the workspace

Workspace-level Jira operations (Manager/Owner only):

| Action | Description |
|--------|-------------|
| Connect | Link workspace to a Jira account |
| Update credentials | Rotate email or API token |
| List projects | Browse all Jira projects accessible with current credentials |
| Import projects | Create Taskosaur projects from selected Jira projects |
| Sync all | Manually trigger sync for every connected project in the workspace |
| Disconnect | Remove the workspace Jira connection |

---

### Jira - Project Level

Link a single Taskosaur project to a specific Jira project for ongoing bidirectional sync.

1. Open a project → **Settings** → **Integrations** → **Connect Jira**
2. Provide:
   - **Jira Site URL** - e.g. `https://yourorg.atlassian.net`
   - **Jira Project Key** - the key shown in Jira (e.g. `PROJ`)
   - **Email** - your Atlassian account email
   - **API Token** - your Atlassian API token
   - **Sync Interval** - minutes between auto-syncs (5-1440, default: 15)
   - **Status Mappings** _(optional)_ - map Jira status IDs to Taskosaur status IDs

> **Tip:** Use the **Validate & List Projects** endpoint before connecting to discover available project keys without needing to know one in advance.

---

### JIRA_ALLOWED_HOSTS

All Jira site URLs are validated against an SSRF allowlist before any outbound request. Set `JIRA_ALLOWED_HOSTS` in your `.env` to control which hostnames are permitted.

| Value | Behavior |
|-------|----------|
| _(unset or blank)_ | Defaults to `*.atlassian.net` - Atlassian Cloud only |
| `*.atlassian.net` | Explicit Atlassian Cloud only |
| `jira.mycompany.com` | Single self-hosted Jira Data Center instance |
| `jira.mycompany.com,*.atlassian.net` | Both self-hosted DC and Atlassian Cloud |
| `*` | Any host - **not recommended in production** |

Wildcards follow cert-wildcard semantics: `*.atlassian.net` matches `yourorg.atlassian.net` but **not** `sub.yourorg.atlassian.net`.

Regardless of this setting, the server always blocks any hostname that resolves to a private, loopback, or link-local IP (RFC 1918, `169.254.x.x`, `::1`, carrier-grade NAT, multicast, etc.). Every address a name resolves to is checked, not just the first, so a name answering with one public and one private address is refused.

The request is then sent to the address that was checked rather than to the name. A hostname in the URL is resolved a second time when the socket opens, and that second lookup is the gap DNS rebinding lives in; sending to an address means there is no second lookup to answer. The name still governs TLS through SNI, so a certificate that does not cover the site fails the handshake, and it still travels in the `Host` header, so virtual hosting works normally. Redirects are refused, because a redirect names a destination none of those checks has seen.

### AI_ALLOWED_HOSTS and AI_ALLOW_PRIVATE_ENDPOINTS

The AI provider endpoint is read from settings that any signed-in user can write, so it is held to the same rules as the Jira site URL: allowlist, resolved-address check, pinned connection, no redirects.

| Variable | Behavior |
|-------|----------|
| `AI_ALLOWED_HOSTS` _(unset)_ | Any public host is permitted |
| `AI_ALLOWED_HOSTS=api.openai.com,*.anthropic.com` | Only those providers |
| `AI_ALLOW_PRIVATE_ENDPOINTS` _(unset or `false`)_ | Endpoints on the server's own network are refused |
| `AI_ALLOW_PRIVATE_ENDPOINTS=true` | Permits `localhost` and private ranges, for a self-hosted model server |

`AI_ALLOW_PRIVATE_ENDPOINTS` is off by default on purpose. With it on, anyone who can edit AI settings can make the server issue requests to anything it can reach, so enable it only together with a narrow `AI_ALLOWED_HOSTS`.

Credentials are encrypted at rest using AES-256-GCM.

---

### Trello - Workspace Level

Connect your Trello account once at the workspace level, then browse and import Trello boards as Taskosaur projects.

1. Get your API key at `https://trello.com/power-ups/admin`
2. Generate a token via `https://trello.com/1/authorize?expiration=never&scope=read,write&response_type=token&key=YOUR_KEY`
3. In Taskosaur, open **Workspace Settings** → **Integrations** → **Connect Trello**
4. Provide:
   - **API Key** - your personal Trello API key
   - **Token** - the token generated above
   - **Workspace ID** _(optional)_ - filter boards to a specific Trello workspace
5. Use **Browse Boards** to see available boards, then select which to import
6. Use **Sync All** to manually sync all connected boards in the workspace

---

### Trello - Project Level

Link a single Taskosaur project to a specific Trello board for ongoing sync.

1. Open a project → **Settings** → **Integrations** → **Connect Trello**
2. Provide:
   - **Board ID** - the short link from the board URL (the 8-character alphanumeric code, e.g. `aBcDeFgH` in `trello.com/b/aBcDeFgH/board-name`)
   - **API Key** - your personal Trello API key
   - **Token** - your Trello token
   - **Sync Interval** - minutes between auto-syncs (5-1440, default: 15)
   - **Status Mappings** _(optional)_ - map Trello list IDs to Taskosaur status IDs

Trello credentials are encrypted at rest. The Trello API host (`api.trello.com`) is hardcoded server-side and cannot be redirected.

---

## Features

_Taskosaur is actively under development. The following features represent our planned capabilities, with many already implemented and others in progress._

### 🤖 Conversational AI Task Execution Capabilities

🎯 **Conversational Task Execution In-App**

- **In-App Chat Interface**: Converse with AI directly within Taskosaur to execute tasks
- **Browser-Based Task Execution**: AI navigates the interface, fills forms, and completes tasks in real-time
- **Multi-Step Workflow Processing**: Execute complex workflows with a single conversational command
- **Context Understanding**: AI recognizes your current workspace, project, and team context
- **Proactive Suggestions**: AI identifies bottlenecks and suggests improvements through conversation

🧠 **Natural Language Processing**

- Understands complex project management requests
- Extracts actions, parameters, and context from conversational inputs
- Infers missing details from current context

⚡ **Action Execution**

- Live browser automation in real-time
- Bulk operations on multiple tasks at once
- Works within your existing workflows

🚀 **Project Workflow Support**

- Sprint planning with task analysis
- Task assignment based on team capacity
- Project timeline forecasting

**Conversational AI Task Execution Examples:**

- "Set up Q1 marketing campaign: create workspace, add team, set up 3 projects with standard templates"
- "Analyze all overdue tasks and reschedule based on team capacity and priorities"
- "Create automated workflow: high-priority bugs → assign to senior dev → notify team lead"
- "Generate sprint retrospective with team velocity analysis and improvement suggestions"
- "Migrate all design tasks from old project to new workspace with updated assignments"

### Organization Management

- **Multi-tenant Architecture**: Planned support for multiple organizations with isolated data
- **Workspace Organization**: Group projects within workspaces for better organization
- **Role-based Access Control**: Implementing granular permissions (Admin, Manager, Member, Viewer)
- **Team Management**: Invite and manage team members across organizations

### Project Management

- **Flexible Project Structure**: Create and manage projects with custom workflows
- **Sprint Planning**: Planned agile sprint management with planning and tracking
- **Task Dependencies**: Working on relationships between tasks with various dependency types
- **Custom Workflows**: Implementing custom status workflows for different project needs

### Task Management

- **Rich Task Types**: Support for Tasks, Bugs, Epics, Stories, and Subtasks
- **Priority Management**: Set task priorities from Lowest to Highest
- **Custom Fields**: Add custom fields to capture project-specific data
- **Labels & Tags**: Organize tasks with customizable labels
- **Time Tracking**: Track time spent on tasks with detailed logging
- **File Attachments**: Attach files and documents to tasks
- **Comments & Mentions**: Collaborate through task comments with @mentions
- **Task Watchers**: Subscribe to task updates and notifications

### Multiple Views

- **Kanban Board**: Visual task management with drag-and-drop
- **Calendar View**: Planned schedule and timeline visualization
- **Gantt Charts**: Planned project timeline and dependency visualization
- **List View**: Traditional table-based task listing
- **Analytics Dashboard**: Working toward project metrics, burndown charts, and team velocity

### Automation & Integrations

- **Automation Rules**: Planned custom automation workflows
- **Email Notifications**: Automated email alerts for task updates
- **Real-time Updates**: Live updates using WebSocket connections
- **Activity Logging**: Comprehensive audit trail of all changes
- **Search Functionality**: Working toward global search across projects and tasks
- **Jira Sync**: Bidirectional sync with Jira Cloud and self-hosted Data Center (configurable via `JIRA_ALLOWED_HOSTS`)
- **Trello Import**: Sync Trello boards and cards into Taskosaur projects

### Analytics & Reporting

- **Sprint Burndown Charts**: Planned sprint progress tracking
- **Team Velocity**: Planned team performance monitoring over time
- **Task Distribution**: Working toward task allocation and workload analysis
- **Custom Reports**: Planned project-specific report generation

## Quick Start

### Prerequisites

- Node.js 22+ and npm
- PostgreSQL 13+
- Redis 6+ (for background jobs)

### Installation

1. **Clone the repository**

   ```bash
   git clone https://github.com/Taskosaur/Taskosaur.git taskosaur
   cd taskosaur
   ```

2. **Install dependencies**

   ```bash
   npm install
   ```

   This will automatically:
   - Install all workspace dependencies (frontend and backend)
   - Set up Husky git hooks for code quality

3. **Environment Setup**

   Create a `.env` file in the root directory with the following configuration:

   ```env
   # Database Configuration
   DATABASE_URL="postgresql://your-db-username:your-db-password@localhost:5432/taskosaur"

   # Authentication
   JWT_SECRET=""          # fill all blank secrets with: npm run setup:secrets
   JWT_REFRESH_SECRET=""
   JWT_EXPIRES_IN="15m"
   JWT_REFRESH_EXPIRES_IN="7d"

   # Redis Configuration (for Bull Queue)
   REDIS_HOST=localhost
   REDIS_PORT=6379
   REDIS_PASSWORD=

   # Email Configuration (for notifications)
   SMTP_HOST=smtp.gmail.com
   SMTP_PORT=587
   SMTP_USER=your-email@gmail.com
   SMTP_PASS=your-app-password
   SMTP_FROM=noreply@taskosaur.com

   # Frontend URL (for email links)
   FRONTEND_URL=http://localhost:3000

   # File Upload
   UPLOAD_DEST="./uploads"
   MAX_FILE_SIZE=10485760

   # Queue Configuration
   MAX_CONCURRENT_JOBS=5
   JOB_RETRY_ATTEMPTS=3

   # Frontend Configuration
   NEXT_PUBLIC_API_BASE_URL=http://localhost:3001/api
   ```

4. **Setup Database**

   ```bash
   # Run database migrations
   npm run db:migrate

   # Seed the database with core data
   npm run db:seed
   ```

5. **Start the Application**

   ```bash
   # Development mode (with hot reload for both frontend and backend)
   npm run dev

   # Or start individually
   npm run dev:frontend    # Start frontend only
   npm run dev:backend     # Start backend only
   ```

6. **Access the Application**
   - Frontend: [http://localhost:3000](http://localhost:3000)
   - Backend API: [http://localhost:3001/api](http://localhost:3001/api)
   - API Documentation: [http://localhost:3001/api/docs](http://localhost:3001/api/docs)

## Development

### Available Commands

All commands are run from the root directory. Environment variables are automatically loaded from the root `.env` file.

#### Development

```bash
# Start both frontend and backend
npm run dev

# Start individually
npm run dev:frontend       # Start frontend dev server
npm run dev:backend        # Start backend dev server with hot reload
```

#### Build

```bash
# Build all workspaces
npm run build

# Build individually
npm run build:frontend     # Build frontend for production
npm run build:backend      # Build backend for production
npm run build:dist         # Build complete distribution package
```

#### Database Operations

```bash
npm run db:migrate         # Run database migrations
npm run db:migrate:deploy  # Deploy migrations (production)
npm run db:reset           # Reset database (deletes all data!)
npm run db:seed            # Seed database with core data
npm run db:seed:admin      # Seed database with admin user
npm run db:generate        # Generate Prisma client
npm run db:studio          # Open Prisma Studio
npm run prisma             # Run Prisma CLI commands
```

#### Testing

```bash
npm run test               # Run all tests
npm run test:frontend      # Run frontend tests
npm run test:backend       # Run backend unit tests
npm run test:watch         # Run backend tests in watch mode
npm run test:cov           # Run backend tests with coverage
npm run test:e2e           # Run backend end-to-end tests
```

#### Code Quality

```bash
npm run lint               # Lint all workspaces
npm run lint:frontend      # Lint frontend code
npm run lint:backend       # Lint backend code
npm run format             # Format backend code with Prettier
```

#### Cleanup

```bash
npm run clean              # Clean all workspaces and root
npm run clean:frontend     # Clean frontend build artifacts
npm run clean:backend      # Clean backend build artifacts
```

### Code Quality & Git Hooks

Automatic code formatting and linting with **Prettier**, **ESLint**, and **Husky**.

```bash
# Lint all workspaces
npm run lint                # Lint all workspaces

# Lint individually
npm run lint:frontend       # Frontend only
npm run lint:backend        # Backend only

# Format backend code
npm run format              # Format backend code with Prettier
```

**Pre-commit Hook**: Automatically formats, lints, and validates code on every commit via Husky.

```bash
# Commits run checks automatically
git commit -m "feat: add feature"

# Bypass checks in emergencies only
git commit -m "fix: urgent hotfix" --no-verify
```

## Project Structure

```
taskosaur/
├── backend/                 # NestJS Backend
│   ├── src/
│   │   ├── modules/        # Feature modules
│   │   ├── config/         # Configuration files
│   │   ├── gateway/        # WebSocket gateway
│   │   └── prisma/         # Database service
│   ├── prisma/             # Database schema and migrations
│   └── uploads/            # File uploads
├── frontend/               # Next.js Frontend
│   ├── src/
│   │   ├── app/           # App Router pages
│   │   ├── components/    # React components
│   │   ├── contexts/      # React contexts
│   │   ├── hooks/         # Custom hooks
│   │   ├── styles/        # CSS styles
│   │   ├── types/         # TypeScript types
│   │   └── utils/         # Utility functions
│   └── public/            # Static assets
└── README.md
```

## Deployment

### Production Deployment

#### Using Docker (Recommended)

```bash
# Clone the repository
git clone https://github.com/Taskosaur/Taskosaur.git taskosaur
cd taskosaur

# Setup environment variables
cp .env.example .env
node scripts/generate-secrets.js
```

**⚠️ IMPORTANT:** Edit `.env` and update with secure production values:
- `generate-secrets.js` fills the blank `JWT_SECRET`, `JWT_REFRESH_SECRET` and `ENCRYPTION_KEY`. The server refuses to start in production without them, or with a value that was published in this repository
- Set `TRUST_PROXY` to the number of reverse proxies in front of the server, so rate limits count real client addresses
- Set secure database credentials
- Configure your domain URLs (`FRONTEND_URL`, `CORS_ORIGIN`, `NEXT_PUBLIC_API_BASE_URL`)
- Configure SMTP settings for email notifications
- **Never use the example/default values in production**

```bash
# Build and run with Docker Compose
docker-compose -f docker-compose.prod.yml up -d
```

#### Manual Deployment

**Prerequisites for Production:**

- Node.js 22+ LTS
- PostgreSQL 13+
- Redis 6+
- Reverse proxy (Nginx recommended)

**Deployment Steps:**

```bash
# From root directory
npm install

# Run database migrations
npm run db:migrate:deploy

# Generate Prisma client
npm run db:generate

# Build distribution package
npm run build:dist

# Start the application
# Backend: dist/main.js
# Frontend: dist/public/
# Serve with your preferred Node.js process manager (PM2, systemd, etc.)
```

#### Environment Variables for Production

Update your `.env` file for production:

```env
NODE_ENV=production

# Database Configuration
DATABASE_URL="postgresql://username:password@your-db-host:5432/taskosaur"

# Authentication
JWT_SECRET=""              # openssl rand -hex 32
JWT_REFRESH_SECRET=""      # openssl rand -hex 32

# Encryption for stored credentials
ENCRYPTION_KEY=""          # openssl rand -hex 32

# Number of reverse proxies in front of the server
TRUST_PROXY=1

# Redis Configuration
REDIS_HOST="your-redis-host"
REDIS_PORT=6379
REDIS_PASSWORD="your-redis-password"

# CORS Configuration
CORS_ORIGIN="https://your-domain.com"

# Frontend Configuration
NEXT_PUBLIC_API_BASE_URL=https://api.your-domain.com/api
FRONTEND_URL=https://your-domain.com
```

#### Hosting Platforms

**Recommended platforms:**

- **Backend**: Railway, Render, DigitalOcean App Platform
- **Frontend**: Vercel, Netlify, Railway
- **Database**: Railway PostgreSQL, Supabase, AWS RDS
- **Redis**: Railway Redis, Redis Cloud, AWS ElastiCache

## API Documentation

The API documentation is automatically generated using Swagger:

- Development: http://localhost:3000/api/docs
- Production: `https://api.your-domain.com/api/docs`

## Contributing

We welcome contributions! Please see our [Contributing Guidelines](CONTRIBUTING.md) for details.

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'feat: add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

### Development Guidelines

- **Code Style**: Follow the existing code style, linters run automatically on commit
- **TypeScript**: Use strict TypeScript with proper type annotations
- **Testing**: Write tests for new features and bug fixes
- **Documentation**: Update documentation for any API changes
- **Commit Messages**: Use conventional commit messages (feat, fix, docs, etc.)

## License

This project is licensed under the Business Source License - see the [LICENSE](LICENSE.md) file for details.

## Acknowledgments

- [NestJS](https://nestjs.com/) - Backend framework
- [Next.js](https://nextjs.org/) - Frontend framework
- [Prisma](https://prisma.io/) - Database ORM
- [Tailwind CSS](https://tailwindcss.com/) - CSS framework

## Support

- Email: support@taskosaur.com
- Discord: [Join our community](https://discord.gg/5cpHUSxePp)
- Issues: [GitHub Issues](https://github.com/Taskosaur/Taskosaur/issues)
- Discussions: [GitHub Discussions](https://github.com/Taskosaur/Taskosaur/discussions)

---

Built with love by the Taskosaur team
