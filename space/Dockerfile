# The bot of github.com/gz00001/2048-trainer, playing the original 2048 in the visitor's browser.
FROM node:22-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev git ca-certificates curl
WORKDIR /build
ARG BOT=main
ARG GAME=478b6ec346e3787f589e4af751378d06ded4cbbc
RUN git clone -q https://github.com/gabrielecirulli/2048 game && git -C game checkout -q $GAME
RUN git clone -q https://github.com/gz00001/2048-trainer bot && git -C bot checkout -q $BOT
RUN gcc -O3 -march=x86-64-v2 -fno-strict-aliasing -o 2048-bot bot/native/bot.c -lpthread -lm
RUN node bot/space/make-page.mjs game page
# what the bot has learned
ARG NET=https://github.com/gz00001/2048-trainer/releases/download/network-1/2048.net
RUN curl -fsSL --retry 3 -o 2048.net $NET
# The endgame tables take a quarter of an hour. Without them it loses most games right before the largest tiles merge.
RUN ./2048-bot 2048.net --games 1 --tables 3.6 --keep-tables tables.bin

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /build/2048-bot /build/2048.net /build/tables.bin /build/bot/space/server.mjs ./
COPY --from=build /build/page ./page
USER node
EXPOSE 7860
CMD ["node", "server.mjs", "--page", "page", "--bot", "./2048-bot", "--net", "2048.net", "--keep-tables", "tables.bin"]
