FROM mcr.microsoft.com/playwright:v1.62.1-jammy

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY . .

CMD ["node", "--expose-gc", "--max-old-space-size=192", "src/api/server.js"]
