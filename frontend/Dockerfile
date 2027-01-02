# 저장소 뿌리에서 빌드한다: 화면 빌드가 third_party/(한글 편집기 플러그인·DOCX 엔진)를 읽는다.
#   docker build -f frontend/Dockerfile -t coredotdocs-web .
FROM node:24-alpine AS build
# git: rhwp-studio 소스를 고정한 태그로 받는다 (third_party/ieumoffice-hwp/build-studio.mjs)
RUN apk add --no-cache git && corepack enable
WORKDIR /app/frontend
COPY frontend/package.json frontend/pnpm-lock.yaml frontend/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY third_party /app/third_party
COPY frontend ./
ARG NEXT_PUBLIC_API_URL=http://localhost:8000
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
RUN pnpm build

# 런타임: Next standalone 출력만 복사 (pnpm·corepack·node_modules 전체 불필요)
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000
COPY --from=build /app/frontend/.next/standalone ./
COPY --from=build /app/frontend/.next/static ./.next/static
COPY --from=build /app/frontend/public ./public
EXPOSE 3000
CMD ["node", "server.js"]
