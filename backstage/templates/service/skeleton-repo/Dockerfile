# Reference app image (ADR-0029). Both bases are pinned by digest. The build
# runs once on the builder's own platform and publishes a framework-dependent
# app, which runs unchanged on linux/amd64 and linux/arm64, so no stage runs
# under emulation. The runtime is Microsoft's chiseled image: no shell, no
# package manager, and a non-root user.
FROM --platform=$BUILDPLATFORM mcr.microsoft.com/dotnet/sdk:10.0@sha256:aff8e56307cc2389d1b07d60a2d9512402361d445be6e24630e1edf89ae50bcd AS build
WORKDIR /src
COPY global.json Directory.Build.props ./
COPY src/App/App.csproj src/App/packages.lock.json src/App/
RUN dotnet restore src/App --locked-mode
COPY src/ src/
RUN dotnet publish src/App -c Release --no-restore -o /out -p:UseAppHost=false

FROM mcr.microsoft.com/dotnet/aspnet:10.0-noble-chiseled@sha256:2721816bf06e13da5a162a9e3ee759ae475697f75730e25cca647976034896e0
WORKDIR /app
COPY --from=build /out .
USER $APP_UID
ENV PORT=8080
EXPOSE 8080
# The runtimes use the WebService healthPath, not this; it is for docker run
# and the release gate's logs. The image has no curl, so the app probes itself.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["dotnet", "App.dll", "healthcheck"]
ENTRYPOINT ["dotnet", "App.dll"]
