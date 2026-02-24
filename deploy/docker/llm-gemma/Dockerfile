FROM debian:bookworm-slim AS build

ARG LLAMA_CPP_REPO=https://github.com/ggerganov/llama.cpp.git
ARG LLAMA_CPP_REF=master

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      build-essential \
      cmake \
      git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src
RUN git clone --depth 1 --branch "${LLAMA_CPP_REF}" "${LLAMA_CPP_REPO}" llama.cpp

WORKDIR /src/llama.cpp
RUN set -eux; \
    CMAKE_FLAGS="-DCMAKE_BUILD_TYPE=Release -DLLAMA_BUILD_SERVER=ON -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF"; \
    if [ "$(dpkg --print-architecture)" = "arm64" ]; then \
      CMAKE_FLAGS="${CMAKE_FLAGS} -DGGML_NATIVE=OFF -DGGML_CPU_ARM_ARCH=armv8-a"; \
    fi; \
    cmake -S . -B build ${CMAKE_FLAGS}; \
    cmake --build build --config Release --target llama-server -j"$(nproc)"

FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      libgomp1 \
      tini \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=build /src/llama.cpp/build/bin/llama-server /usr/local/bin/llama-server
COPY --from=build /src/llama.cpp/build/bin/*.so* /usr/local/lib/
COPY deploy/docker/llm-gemma/start-llama-server.sh /usr/local/bin/start-llama-server.sh
RUN chmod +x /usr/local/bin/start-llama-server.sh \
    && ldconfig

EXPOSE 8081
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/start-llama-server.sh"]
