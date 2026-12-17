// SPDX-License-Identifier: GPL-3.0-or-later
export function fitWidth(widthPoints: number, widthCss: number, dpr: number) {
  return (widthCss * dpr) / widthPoints;
}
