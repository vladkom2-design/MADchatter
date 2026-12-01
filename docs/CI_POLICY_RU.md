# Политика CI — выборочные проверки

Дата: 2026-12-01  
Workflow: `.github/workflows/server-foundation.yml`

## Зачем изменён CI

Раньше каждый запуск последовательно выполнял Dashboard checks, все server unit tests, Python media-worker tests, сборку Docker images и полный PostgreSQL/Redis/Compose integration cycle. Поэтому, например, изменение только server-кода повторно запускало независимые Dashboard и media-worker проверки, а изменение только документации запускало весь набор.

Теперь проверки выбираются по изменённым файлам. Тесты не удаляются: они запускаются в своём компонентном job и остаются доступны через ручной полный прогон.

## Матрица запуска

| Изменённые файлы | Что запускается |
| --- | --- |
| `src/**`, `scripts/**`, `public/**`, `assets/**`, root package/build config | Dashboard typecheck, 77 regression suites, production build |
| `server/**` | Server typecheck, unit tests, build; PostgreSQL/Redis + Compose integration |
| `media-worker/**` | Python media-worker tests; PostgreSQL/Redis + Compose integration |
| `deploy/**`, `.dockerignore` | Compose/security assertions, Docker image builds, PostgreSQL/Redis integration and API/Runtime readiness |
| `.github/workflows/**`, `AGENTS.md` | Полный набор всех четырёх направлений |
| `docs/**`, README/CONTRIBUTING/CHANGELOG | Только changed-area detection и общий статус; кодовые suites пропускаются |

Серверные изменения намеренно продолжают запускать server tests и интеграционный цикл: эти проверки покрывают общие контракты PostgreSQL, Redis, Runtime и deployment. Независимые Dashboard и Python suites при этом не запускаются без изменения соответствующего компонента.

## Полная проверка

`workflow_dispatch` всегда запускает все направления независимо от diff:

1. Dashboard checks.
2. Server typecheck, unit tests и production build.
3. Media-worker pytest suite.
4. PostgreSQL/Redis integration, Compose assertions, сборка образов, migrations/idempotency и API/Runtime readiness.

Использовать полный ручной прогон перед приёмкой крупного этапа, релизом, изменением общих инфраструктурных контрактов или при подозрении на межкомпонентную регрессию.

Контрольный полный запуск после внедрения выборочной матрицы: [GitHub Actions #200](https://github.com/vladkom2-design/MADchatter/actions/runs/46252741008) на commit `4b7ee07fb82466c8ee6224a1535ec82fb3cb3d5b` завершился `success`; все четыре направления и общий validation job прошли.



Проверка соответствия workflow: правило `docs/*|README.md|CONTRIBUTING.md|CHANGELOG.md` намеренно не устанавливает ни один компонентный флаг. Поэтому docs-only commit запускает detection и aggregate validation, а Dashboard/Server/Media/Compose suites пропускаются. Изменение самого workflow по-прежнему запускает полный набор.

Проверка обновлённого selector: [GitHub Actions #270](https://github.com/vladkom2-design/MADchatter/actions/runs/46630499949) на commit e8adf0e62e78206ec32816c6b6dff70f8bb83443 завершился success; workflow change корректно запустил все четыре направления и aggregate validation. Само правило docs-only дополнительно проверяется следующим documentation-only commit.

## Стабильный CI status

Job `Validate server Foundation` остаётся единым итоговым статусом для branch protection. Он завершается успешно, когда все выбранные jobs прошли, а незатронутые направления были корректно пропущены. Ошибка выбранного job, отмена или ошибка определения изменённых областей делает итоговый статус неуспешным.

## Принципы

- Не удалять регрессионные тесты только потому, что их этап принят.
- Не гонять независимые suites при изменениях вне их компонента.
- Не повторять Docker builds: integration job строит Compose service images один раз и использует их для миграций, integration tests и smoke test.
- Документационные изменения не должны заново собирать и тестировать весь сервер.
- Ручной полный прогон остаётся обязательным контрольным инструментом перед крупной приёмкой.
- При изменении зависимостей, build config или самого workflow расширять соответствующие path rules осознанно.
