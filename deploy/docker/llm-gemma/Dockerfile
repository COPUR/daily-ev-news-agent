FROM debian:bookworm-slim@sha256:88200866dfff7ea7f5cbcb6ec7c8a701889efe6fe859fe64d6990e4b07ea4171 AS build

ARG LLAMA_CPP_REPO=https://github.com/ggerganov/llama.cpp.git
ARG LLAMA_CPP_REF=4d9176092d00586775af140581bb0b558ddc4389

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      build-essential \
      cmake \
      git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
RUN git init llama.cpp \
    && cd llama.cpp \
    && git remote add origin "${LLAMA_CPP_REPO}" \
    && git fetch --depth 1 origin "${LLAMA_CPP_REF}" \
    && git checkout --detach FETCH_HEAD \
    && test "$(git rev-parse HEAD)" = "${LLAMA_CPP_REF}"

WORKDIR /src/llama.cpp
RUN set -eux; \
    CMAKE_FLAGS="-DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF"; \
    if [ "$(dpkg --print-architecture)" = "arm64" ]; then \
      CMAKE_FLAGS="${CMAKE_FLAGS} -DGGML_NATIVE=OFF -DGGML_CPU_ARM_ARCH=armv8-a"; \
    fi; \
    cmake -S . -B build ${CMAKE_FLAGS}; \
    cmake --build build --config Release --target llama-server -j"$(nproc)"

FROM debian:bookworm-slim@sha256:88200866dfff7ea7f5cbcb6ec7c8a701889efe6fe859fe64d6990e4b07ea4171

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      libgomp1 \
      tini \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 10001 llm \
    && useradd --system --uid 10001 --gid 10001 --home-dir /app --shell /usr/sbin/nologin llm

WORKDIR /app

COPY --from=build /src/llama.cpp/build/bin/llama-server /usr/local/bin/llama-server
COPY --from=build /src/llama.cpp/build/bin/*.so* /usr/local/lib/
COPY deploy/docker/llm-gemma/start-llama-server.sh /usr/local/bin/start-llama-server.sh
RUN chmod +x /usr/local/bin/start-llama-server.sh \
    && ldconfig \
    && chown -R 10001:10001 /app

EXPOSE 8081
USER 10001:10001
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-llama-server.sh"]
