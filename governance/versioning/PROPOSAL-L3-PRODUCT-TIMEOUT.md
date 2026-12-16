# Propuesta: límite del control `product` de L3 desde el lock y `python-service` editable

Estado: propuesta en el PR #200 hacia `develop`. No está publicada en ninguna release. La merge y la versión que la publique son decisiones humanas.

## Problema

- L3 ejecuta `productSetupCommand` y `productTestCommand` del perfil con un límite fijo de 10 minutos por paso (v4.0.1 y v4.0.2). El lock no tiene forma de configurarlo.
- `python-service` instala el proyecto sin `-e` (`pip install . -r requirements-dev.txt`). Las pruebas y las CLI que leen el árbol fuente fallan instaladas desde `site-packages`. En gi-common-reference fallan 5 pruebas de `test_release_incorporation` porque la CLI busca `docs/dependency-graph.json` junto al paquete instalado.

## Cambio

- **Campo `productTimeoutMinutes` en el lock.** Es opcional: un entero de 1 a 120, con 10 por defecto, que es el valor fijo actual. Para los consumidores que no lo fijan, el comportamiento no cambia.
  - Se aplica a cada paso de producto.
  - Un paso que lo supera se corta y se informa como «killed by the N-minute limit (productTimeoutMinutes)».
  - Un valor inválido falla sin ejecutar nada.
- **El lock que juzga es el de la rama base**, igual que el perfil, para que un PR no pueda subirse su propio límite. Si el PR cambia el valor efectivo, el detalle de `product` lo informa. Sin lock base (primera adopción, o una corrida local sin `--base`) se usa el lock del PR, igual que con `productDir`. Un lock base que no es un objeto JSON falla cerrado.
- **`python-service` instala en modo editable:** `pip install -e . -r requirements-dev.txt`.

## Despliegue en dos pasos

1. **Adoptar la release que conoce el campo.** El consumidor la adopta con `ai-native upgrade` en un PR que no fija `productTimeoutMinutes`. Si el campo se agrega en el mismo PR, falla el control `lock`, porque se valida contra el esquema de la release fijada en la base, que no lo conoce.
2. **Fijar el límite, si hace falta.** Se hace en un PR posterior y rige desde su merge.

## Delta del consumidor (python-service)

- `requirements-dev.txt` no debe reinstalar el proyecto como `.` ni como `.[extra]`: pip rechaza `-e .` junto con `.` (ResolutionImpossible). Para los extras se usa `-e .[dev]`.
- Este cambio va en el mismo PR que adopta la release. Con la release anterior, `.[dev]` sigue siendo el valor correcto.

## Evidencia

- **CI Linux de gi-common-reference** (run 49099817090, `.github/workflows/python.yml` del PR #20 de ese repositorio):
  - con la instalación propuesta: 3615 passed en 6 min 07 s;
  - con v4.0.1: 3610 passed, 5 failed, que son las 5 de la instalación no editable.
- **Pruebas locales:**
  - `runtime/consumer/l3.test.mjs`: incluye un corte real de `spawnSync` con shell, el lock base frente al del PR, la comparación por valor efectivo, un lock base que no es objeto y la posición en `canonical()`.
  - Validadores de contratos, paridad y core.

## Integración y aceptación de confianza

- **Estado.** El check requerido `ai-native/trusted-acceptance` da BLOCKED en este PR: «candidate SUT module evaluation/pilot-gi/pilot.mjs is not a file at the head».
- **Causa (13/12/2026).** Al usar `develop` como base, el manifiesto `acceptance/cases/manifest.json` ya declara el SUT de v4.1.0, que solo existe en las ramas de #190. Es el bloqueo que anticipa `governance/acceptance/TRUSTED-ACCEPTANCE.md` («Sequence for v4.1.0»). No es un defecto de este cambio.
- **Reproducción local.** Se corrió el evaluador de `develop` (`ci/trusted-acceptance/evaluate.mjs`, base `5c7796a`, SHAs completos) en la imagen fijada `node:24.11.1-bookworm`:
  - este PR solo: BLOCKED, igual que en CI;
  - #190 solo: PASS, con 001, 002 y 003 en exit 0;
  - merge local de #190 + este PR: PASS, con los mismos digests de salida.
- **Orden de integración.** Primero #190 en `develop`. Después se actualiza este PR contra `develop`. El único conflicto está en `canonical()` de `runtime/bootstrap/install.mjs` y se resuelve con este orden:
  `schemaVersion, platform, profiles, productDir, productTimeoutMinutes, governance, mcpProfiles, packs, overrides`.
  En el merge local, `l3.test.mjs` y `bootstrap.test.mjs` dieron 60/60.
- **Qué no se cambió.** No se tocaron ni el manifiesto ni el check.

## Fuera de alcance

- `timeout-minutes` del job en `l3-consumer.yml` (plano de control).
- `canonical()` omite `productDir` y `governance`. Es un defecto previo detectado en la revisión: un rollback podría perder esos campos. Queda registrado aquí y no se corrige en este PR.
