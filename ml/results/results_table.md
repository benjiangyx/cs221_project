| method                                      |   coverage@90 |   median area km2 | area vs circle       |
|:--------------------------------------------|--------------:|------------------:|:---------------------|
| GBDT (rate + direction + L:B)               |         0.919 |          1039.848 | 18.25 [15.89, 22.21] |
| App heuristic (wind-cone-v1)                |         0.919 |           258.837 | 3.86 [3.53, 4.73]    |
| Constant-rate circle (no model)             |         0.881 |            73.303 | 1.00 [1.00, 1.00]    |
| Anderson wind ellipse                       |         0.884 |           133.034 | 1.80 [1.70, 1.89]    |
| GBDT radial rate + circle (deployable)      |         0.888 |            67.697 | 1.03 [0.89, 1.13]    |
| GBDT ellipse-head rate + circle             |         0.900 |            72.571 | 1.12 [0.94, 1.24]    |
| GBDT rate + Anderson shape                  |         0.906 |           128.974 | 2.00 [1.67, 2.20]    |
| GBDT radial rate + 8-sector profile         |         0.891 |            69.723 | 1.06 [0.92, 1.16]    |
| GBDT radial rate + 8-sector profile by wind |         0.895 |            69.748 | 1.06 [0.92, 1.16]    |