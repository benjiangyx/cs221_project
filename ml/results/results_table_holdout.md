| method                                      |   coverage@90 |   median area km2 | area vs circle       |
|:--------------------------------------------|--------------:|------------------:|:---------------------|
| GBDT (rate + direction + L:B)               |         0.874 |           880.271 | 19.00 [14.37, 26.64] |
| App heuristic (wind-cone-v1)                |         0.895 |           206.724 | 4.14 [3.62, 5.11]    |
| Constant-rate circle (no model)             |         0.888 |            58.022 | 1.00 [1.00, 1.00]    |
| Anderson wind ellipse                       |         0.855 |           105.093 | 1.82 [1.72, 1.91]    |
| GBDT radial rate + circle (deployable)      |         0.864 |            55.513 | 0.98 [0.81, 1.21]    |
| GBDT ellipse-head rate + circle             |         0.866 |            57.541 | 1.06 [0.83, 1.37]    |
| GBDT rate + Anderson shape                  |         0.854 |            98.426 | 1.88 [1.51, 2.42]    |
| GBDT radial rate + 8-sector profile         |         0.865 |            56.985 | 1.01 [0.84, 1.25]    |
| GBDT radial rate + 8-sector profile by wind |         0.870 |            56.636 | 1.01 [0.83, 1.24]    |