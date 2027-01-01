/**
 * Dixon-Coles Bivariate Poisson & Joint Half-Time/Full-Time Score Grid Engine.
 * Extracted from opta-engine.js for modularity and clean unit testing.
 */

// ── 5. Dixon-Coles Bivariate Poisson Math Engine ──────────────────────────────
export function factorial(n) {
  let r = 1
  for (let i = 2; i <= n; i++) r *= i
  return r
}

export function poissonPmf(lambda, k) {
  return (Math.pow(lambda, k) * Math.exp(-lambda)) / factorial(k)
}

export function dixonColesTau(h, a, lh, la, rho = -0.09) {
  if (h === 0 && a === 0) return 1 - lh * la * rho
  if (h === 0 && a === 1) return 1 + lh * rho
  if (h === 1 && a === 0) return 1 + la * rho
  if (h === 1 && a === 1) return 1 - rho
  return 1
}

export function computeDixonColesProbs(lambdaHome, lambdaAway) {
  const lh = Math.max(0.30, Math.min(3.8, lambdaHome))
  const la = Math.max(0.25, Math.min(3.5, lambdaAway))
  const maxG = 7

  let homeWin = 0
  let draw = 0
  let awayWin = 0
  let homeWinBy1 = 0, homeWinBy2Plus = 0
  let awayWinBy1 = 0, awayWinBy2Plus = 0
  let homeWinToNil = 0, awayWinToNil = 0
  let homeAndO15 = 0, awayAndO15 = 0, drawAndO15 = 0
  let homeAndO25 = 0, awayAndO25 = 0, drawAndO25 = 0
  let homeAndGG = 0, awayAndGG = 0, drawAndGG = 0
  let dc1XAndO15 = 0, dcX2AndO15 = 0, dc12AndO15 = 0
  let dc1XAndGG = 0, dcX2AndGG = 0, dc12AndGG = 0
  let dc1XAndNG = 0, dcX2AndNG = 0, dc12AndNG = 0
  let bttsAndO25 = 0
  let homeOrO25 = 0, homeOrU25 = 0, drawOrO25 = 0, drawOrU25 = 0, awayOrO25 = 0, awayOrU25 = 0
  let homeOrGG = 0, drawOrGG = 0, awayOrGG = 0
  let anyCleanSheet = 0, homeOrAnyCS = 0, drawOrAnyCS = 0, awayOrAnyCS = 0
  let ggOrO25 = 0, btts2Plus = 0
  let g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0
  let bttsYes = 0
  let home0 = 0, home1 = 0, home2 = 0, home3 = 0, home4Plus = 0
  let away0 = 0, away1 = 0, away2 = 0, away3 = 0, away4Plus = 0
  let p00 = 0

  for (let h = 0; h <= maxG; h++) {
    const ph = poissonPmf(lh, h)
    for (let a = 0; a <= maxG; a++) {
      const pa = poissonPmf(la, a)
      const p = Math.max(0, ph * pa * dixonColesTau(h, a, lh, la))
      const tot = h + a
      const isGG = h > 0 && a > 0
      const isAnyCS = h === 0 || a === 0
      if (h === 0 && a === 0) p00 += p

      if (h > a) {
        homeWin += p
        if (h - a === 1) homeWinBy1 += p
        else homeWinBy2Plus += p
        if (a === 0) homeWinToNil += p
        if (tot >= 2) homeAndO15 += p
        if (tot >= 3) homeAndO25 += p
        if (isGG) homeAndGG += p
      } else if (h === a) {
        draw += p
        if (tot >= 2) drawAndO15 += p
        if (tot >= 3) drawAndO25 += p
        if (isGG) drawAndGG += p
      } else {
        awayWin += p
        if (a - h === 1) awayWinBy1 += p
        else awayWinBy2Plus += p
        if (h === 0) awayWinToNil += p
        if (tot >= 2) awayAndO15 += p
        if (tot >= 3) awayAndO25 += p
        if (isGG) awayAndGG += p
      }

      if (h >= a && tot >= 2) dc1XAndO15 += p
      if (a >= h && tot >= 2) dcX2AndO15 += p
      if (h !== a && tot >= 2) dc12AndO15 += p
      if (h >= a && isGG) dc1XAndGG += p
      if (a >= h && isGG) dcX2AndGG += p
      if (h !== a && isGG) dc12AndGG += p
      if (h >= a && !isGG) dc1XAndNG += p
      if (a >= h && !isGG) dcX2AndNG += p
      if (h !== a && !isGG) dc12AndNG += p
      if (isGG && tot >= 3) bttsAndO25 += p
      if (h >= 2 && a >= 2) btts2Plus += p

      // Exact score-grid OR combos & Any Clean Sheet (markets 854..865, 800833)
      if (h > a || tot >= 3) homeOrO25 += p
      if (h > a || tot <= 2) homeOrU25 += p
      if (h === a || tot >= 3) drawOrO25 += p
      if (h === a || tot <= 2) drawOrU25 += p
      if (a > h || tot >= 3) awayOrO25 += p
      if (a > h || tot <= 2) awayOrU25 += p
      if (h > a || isGG) homeOrGG += p
      if (h === a || isGG) drawOrGG += p
      if (a > h || isGG) awayOrGG += p
      if (isAnyCS) anyCleanSheet += p
      if (h > a || isAnyCS) homeOrAnyCS += p
      if (h === a || isAnyCS) drawOrAnyCS += p
      if (a > h || isAnyCS) awayOrAnyCS += p
      if (isGG || tot >= 3) ggOrO25 += p

      if (tot === 0) g0 += p
      else if (tot === 1) g1 += p
      else if (tot === 2) g2 += p
      else if (tot === 3) g3 += p
      else if (tot === 4) g4 += p
      else if (tot === 5) g5 += p
      else if (tot === 6) g6 += p

      if (isGG) bttsYes += p
      if (h === 0) home0 += p
      else if (h === 1) home1 += p
      else if (h === 2) home2 += p
      else if (h === 3) home3 += p
      else home4Plus += p

      if (a === 0) away0 += p
      else if (a === 1) away1 += p
      else if (a === 2) away2 += p
      else if (a === 3) away3 += p
      else away4Plus += p
    }
  }

  const totalMass = homeWin + draw + awayWin || 1
  homeWin /= totalMass
  draw /= totalMass
  awayWin /= totalMass
  homeWinBy1 /= totalMass
  homeWinBy2Plus /= totalMass
  awayWinBy1 /= totalMass
  awayWinBy2Plus /= totalMass
  homeWinToNil /= totalMass
  awayWinToNil /= totalMass
  homeAndO15 /= totalMass
  awayAndO15 /= totalMass
  drawAndO15 /= totalMass
  homeAndO25 /= totalMass
  awayAndO25 /= totalMass
  drawAndO25 /= totalMass
  homeAndGG /= totalMass
  awayAndGG /= totalMass
  drawAndGG /= totalMass
  dc1XAndO15 /= totalMass
  dcX2AndO15 /= totalMass
  dc12AndO15 /= totalMass
  dc1XAndGG /= totalMass
  dcX2AndGG /= totalMass
  dc12AndGG /= totalMass
  dc1XAndNG /= totalMass
  dcX2AndNG /= totalMass
  dc12AndNG /= totalMass
  bttsAndO25 /= totalMass
  btts2Plus /= totalMass
  homeOrO25 /= totalMass
  homeOrU25 /= totalMass
  drawOrO25 /= totalMass
  drawOrU25 /= totalMass
  awayOrO25 /= totalMass
  awayOrU25 /= totalMass
  homeOrGG /= totalMass
  drawOrGG /= totalMass
  awayOrGG /= totalMass
  anyCleanSheet /= totalMass
  homeOrAnyCS /= totalMass
  drawOrAnyCS /= totalMass
  awayOrAnyCS /= totalMass
  ggOrO25 /= totalMass
  bttsYes /= totalMass

  const pG0 = g0 / totalMass, pG1 = g1 / totalMass, pG2 = g2 / totalMass
  const pG3 = g3 / totalMass, pG4 = g4 / totalMass, pG5 = g5 / totalMass, pG6 = g6 / totalMass
  const pH0 = home0 / totalMass, pH1 = home1 / totalMass, pH2 = home2 / totalMass, pH3 = home3 / totalMass
  const pA0 = away0 / totalMass, pA1 = away1 / totalMass, pA2 = away2 / totalMass, pA3 = away3 / totalMass
  const p00Norm = p00 / totalMass

  const over0_5 = Math.max(0, 1 - pG0)
  const over1_5 = Math.max(0, 1 - (pG0 + pG1))
  const over2_5 = Math.max(0, 1 - (pG0 + pG1 + pG2))
  const over3_5 = Math.max(0, 1 - (pG0 + pG1 + pG2 + pG3))

  const asianOver2_0 = pG2 < 0.99 ? over2_5 / (1 - pG2) : over2_5
  const asianOver3_0 = pG3 < 0.99 ? over3_5 / (1 - pG3) : over3_5

  const homeOver0_5 = Math.max(0, 1 - pH0)
  const homeOver1_5 = Math.max(0, 1 - (pH0 + pH1))
  const homeOver2_5 = Math.max(0, 1 - (pH0 + pH1 + pH2))
  const homeOver3_5 = Math.max(0, home4Plus / totalMass)
  const awayOver0_5 = Math.max(0, 1 - pA0)
  const awayOver1_5 = Math.max(0, 1 - (pA0 + pA1))
  const awayOver2_5 = Math.max(0, 1 - (pA0 + pA1 + pA2))
  const awayOver3_5 = Math.max(0, away4Plus / totalMass)

  // Specials: clean sheets, never down, early goals (~65% match time), lead margins
  const homeCleanSheet = pA0
  const awayCleanSheet = pH0
  const earlyIntensity = (lh + la) * 0.65
  const earlyOver0_5 = 1 - Math.exp(-earlyIntensity)
  const earlyOver1_5 = 1 - Math.exp(-earlyIntensity) * (1 + earlyIntensity)
  const anyLead1Goal = Math.min(0.96, 1 - pG0 * 0.90)
  const anyLead2Goals = Math.min(0.92, homeWinBy2Plus + awayWinBy2Plus + 0.05)
  const anyLead3Goals = Math.min(0.75, Math.max(0.02, (homeWinBy2Plus + awayWinBy2Plus) * 0.48))
  const noDrawAndBtts = Math.min(0.85, Math.max(0, homeAndGG + awayAndGG))

  // First goal probabilities
  const lambdaTotal = lh + la || 1
  const firstGoalHome = over0_5 * (lh / lambdaTotal)
  const firstGoalAway = over0_5 * (la / lambdaTotal)

  // Joint (1st Half × 2nd Half) score grid: 1H ~44% scoring intensity, 2H ~56% scoring intensity
  const lh1 = lh * 0.44, la1 = la * 0.44
  const lh2 = lh * 0.56, la2 = la * 0.56
  const maxH = 5
  const pH1Arr = [], pA1Arr = [], pH2Arr = [], pA2Arr = []
  for (let k = 0; k <= maxH; k++) {
    pH1Arr.push(poissonPmf(lh1, k))
    pA1Arr.push(poissonPmf(la1, k))
    pH2Arr.push(poissonPmf(lh2, k))
    pA2Arr.push(poissonPmf(la2, k))
  }

  let jointMass = 0
  let fhHome = 0, fhDraw = 0, fhAway = 0, fh0 = 0, fh1 = 0, fh2 = 0, fh3 = 0, fhGG = 0, fhHomeO15 = 0
  let shHome = 0, shDraw = 0, shAway = 0, sh0 = 0, sh1 = 0, sh2 = 0, sh3 = 0, shGG = 0
  let fhHomeAndO15 = 0, fhAwayAndO15 = 0, shHomeAndO15 = 0, shAwayAndO15 = 0
  let fhDC1XAndO15 = 0, fhDCX2AndO15 = 0, fhDC12AndO15 = 0
  let fhDC1XAndU15 = 0, fhDCX2AndU15 = 0, fhDC12AndU15 = 0
  let shDC1XAndO15 = 0, shDCX2AndO15 = 0, shDC12AndO15 = 0
  let shDC1XAndU15 = 0, shDCX2AndU15 = 0, shDC12AndU15 = 0
  let fhHomeOver0_5 = 0, fhAwayOver0_5 = 0, shHomeOver0_5 = 0, shAwayOver0_5 = 0
  let ftJointHome = 0, ftJointDraw = 0, ftJointAway = 0
  let fhOrFtHome = 0, fhOrFtDraw = 0, fhOrFtAway = 0
  let dc1XAnd1HGG = 0, dcX2And1HGG = 0, dc1XAnd2HGG = 0, dcX2And2HGG = 0
  let winEitherHalfHome = 0, winEitherHalfAway = 0
  let goalInBothHalves = 0, homeScoreBothHalves = 0, awayScoreBothHalves = 0, bothHalvesOver1_5 = 0
  let anyTeamOver1_5 = 0, bttsBothHalves = 0
  let highestScoringHalf1H = 0, highestScoringHalf2H = 0, highestScoringHalfEq = 0
  let fhHomeWinToNil = 0, fhAwayWinToNil = 0, shHomeWinToNil = 0, shAwayWinToNil = 0

  for (let h1 = 0; h1 <= maxH; h1++) {
    const ph1 = pH1Arr[h1]
    for (let a1 = 0; a1 <= maxH; a1++) {
      const p1 = ph1 * pA1Arr[a1]
      const t1 = h1 + a1
      const is1HGG = h1 > 0 && a1 > 0
      const fhHWin = h1 > a1
      const fhD = h1 === a1
      const fhAWin = a1 > h1

      for (let h2 = 0; h2 <= maxH; h2++) {
        const ph2 = pH2Arr[h2]
        const h = h1 + h2
        for (let a2 = 0; a2 <= maxH; a2++) {
          const a = a1 + a2
          const tau = dixonColesTau(h, a, lh, la)
          const p = Math.max(0, p1 * ph2 * pA2Arr[a2] * tau)
          if (p <= 0) continue
          jointMass += p

          const t2 = h2 + a2
          const is2HGG = h2 > 0 && a2 > 0
          const shHWin = h2 > a2
          const shD = h2 === a2
          const shAWin = a2 > h2
          const ftHWin = h > a
          const ftD = h === a
          const ftAWin = a > h

          // 1H marginals
          if (fhHWin) fhHome += p
          else if (fhD) fhDraw += p
          else fhAway += p
          if (is1HGG) fhGG += p
          if (h1 > 0) fhHomeOver0_5 += p
          if (a1 > 0) fhAwayOver0_5 += p
          if (h1 >= 2) fhHomeO15 += p
          if (fhHWin && a1 === 0) fhHomeWinToNil += p
          if (fhAWin && h1 === 0) fhAwayWinToNil += p
          if (fhHWin && t1 >= 2) fhHomeAndO15 += p
          if (fhAWin && t1 >= 2) fhAwayAndO15 += p
          if (h1 >= a1) { if (t1 >= 2) fhDC1XAndO15 += p; else fhDC1XAndU15 += p }
          if (a1 >= h1) { if (t1 >= 2) fhDCX2AndO15 += p; else fhDCX2AndU15 += p }
          if (h1 !== a1) { if (t1 >= 2) fhDC12AndO15 += p; else fhDC12AndU15 += p }
          if (t1 === 0) fh0 += p
          else if (t1 === 1) fh1 += p
          else if (t1 === 2) fh2 += p
          else if (t1 === 3) fh3 += p

          // 2H marginals
          if (shHWin) shHome += p
          else if (shD) shDraw += p
          else shAway += p
          if (is2HGG) shGG += p
          if (h2 > 0) shHomeOver0_5 += p
          if (a2 > 0) shAwayOver0_5 += p
          if (shHWin && a2 === 0) shHomeWinToNil += p
          if (shAWin && h2 === 0) shAwayWinToNil += p
          if (shHWin && t2 >= 2) shHomeAndO15 += p
          if (shAWin && t2 >= 2) shAwayAndO15 += p
          if (h2 >= a2) { if (t2 >= 2) shDC1XAndO15 += p; else shDC1XAndU15 += p }
          if (a2 >= h2) { if (t2 >= 2) shDCX2AndO15 += p; else shDCX2AndU15 += p }
          if (h2 !== a2) { if (t2 >= 2) shDC12AndO15 += p; else shDC12AndU15 += p }
          if (t2 === 0) sh0 += p
          else if (t2 === 1) sh1 += p
          else if (t2 === 2) sh2 += p
          else if (t2 === 3) sh3 += p

          // Joint Full-Time & Cross-Half Events
          if (ftHWin) ftJointHome += p
          else if (ftD) ftJointDraw += p
          else ftJointAway += p

          if (fhHWin || ftHWin) fhOrFtHome += p
          if (fhD || ftD) fhOrFtDraw += p
          if (fhAWin || ftAWin) fhOrFtAway += p

          if (h >= a && is1HGG) dc1XAnd1HGG += p
          if (a >= h && is1HGG) dcX2And1HGG += p
          if (h >= a && is2HGG) dc1XAnd2HGG += p
          if (a >= h && is2HGG) dcX2And2HGG += p

          if (fhHWin || shHWin) winEitherHalfHome += p
          if (fhAWin || shAWin) winEitherHalfAway += p
          if (t1 >= 1 && t2 >= 1) goalInBothHalves += p
          if (h1 >= 1 && h2 >= 1) homeScoreBothHalves += p
          if (a1 >= 1 && a2 >= 1) awayScoreBothHalves += p
          if (t1 >= 2 && t2 >= 2) bothHalvesOver1_5 += p
          if (h >= 2 || a >= 2) anyTeamOver1_5 += p
          if (is1HGG && is2HGG) bttsBothHalves += p
          if (t1 > t2) highestScoringHalf1H += p
          else if (t2 > t1) highestScoringHalf2H += p
          else highestScoringHalfEq += p
        }
      }
    }
  }

  const jm = jointMass || 1
  fhHome /= jm; fhDraw /= jm; fhAway /= jm; fhGG /= jm; fhHomeO15 /= jm
  fh0 /= jm; fh1 /= jm; fh2 /= jm; fh3 /= jm
  shHome /= jm; shDraw /= jm; shAway /= jm; shGG /= jm
  sh0 /= jm; sh1 /= jm; sh2 /= jm; sh3 /= jm
  fhHomeAndO15 /= jm; fhAwayAndO15 /= jm; shHomeAndO15 /= jm; shAwayAndO15 /= jm
  fhDC1XAndO15 /= jm; fhDCX2AndO15 /= jm; fhDC12AndO15 /= jm
  fhDC1XAndU15 /= jm; fhDCX2AndU15 /= jm; fhDC12AndU15 /= jm
  shDC1XAndO15 /= jm; shDCX2AndO15 /= jm; shDC12AndO15 /= jm
  shDC1XAndU15 /= jm; shDCX2AndU15 /= jm; shDC12AndU15 /= jm
  fhHomeOver0_5 /= jm; fhAwayOver0_5 /= jm; shHomeOver0_5 /= jm; shAwayOver0_5 /= jm
  ftJointHome /= jm; ftJointDraw /= jm; ftJointAway /= jm
  fhOrFtHome /= jm; fhOrFtDraw /= jm; fhOrFtAway /= jm
  dc1XAnd1HGG /= jm; dcX2And1HGG /= jm; dc1XAnd2HGG /= jm; dcX2And2HGG /= jm
  winEitherHalfHome /= jm; winEitherHalfAway /= jm
  goalInBothHalves /= jm; homeScoreBothHalves /= jm; awayScoreBothHalves /= jm; bothHalvesOver1_5 /= jm
  anyTeamOver1_5 /= jm; bttsBothHalves /= jm
  highestScoringHalf1H /= jm; highestScoringHalf2H /= jm; highestScoringHalfEq /= jm
  fhHomeWinToNil /= jm; fhAwayWinToNil /= jm; shHomeWinToNil /= jm; shAwayWinToNil /= jm

  const fhOver0_5 = Math.max(0, 1 - fh0)
  const fhOver1_5 = Math.max(0, 1 - (fh0 + fh1))
  const shOver0_5 = Math.max(0, 1 - sh0)
  const shOver1_5 = Math.max(0, 1 - (sh0 + sh1))

  const neverDownHome = Math.min(0.95, homeWin + draw * 0.42)
  const neverDownAway = Math.min(0.92, awayWin + draw * 0.42)

  // 1UP Early Payout (lead by 1+ goal at any time in match) & 2UP Early Payout
  const oneUpHome = Math.min(0.96, homeWin + draw * 0.56 + awayWin * 0.22)
  const oneUpAway = Math.min(0.94, awayWin + draw * 0.48 + homeWin * 0.18)
  const twoUpBoostH = lh >= 1.45 ? 0.055 : 0.035
  const twoUpBoostA = la >= 1.35 ? 0.050 : 0.030
  const twoUpHome = Math.min(0.95, homeWin + twoUpBoostH * (1 - homeWin))
  const twoUpAway = Math.min(0.92, awayWin + twoUpBoostA * (1 - awayWin))
  const homeLead2Goals = Math.min(0.90, homeWinBy2Plus + 0.03)
  const awayLead2Goals = Math.min(0.88, awayWinBy2Plus + 0.03)

  return {
    homeWin,
    draw,
    awayWin,
    p00: p00Norm,
    ftJointHome,
    ftJointDraw,
    ftJointAway,
    homeWinBy1,
    homeWinBy2Plus,
    awayWinBy1,
    awayWinBy2Plus,
    homeWinToNil,
    awayWinToNil,
    homeCleanSheet,
    awayCleanSheet,
    anyCleanSheet,
    oneUpHome,
    oneUpAway,
    twoUpHome,
    twoUpAway,
    homeLead2Goals,
    awayLead2Goals,
    neverDownHome,
    neverDownAway,
    dc1X: Math.min(0.97, homeWin + draw),
    dcX2: Math.min(0.97, awayWin + draw),
    dc12: Math.min(0.96, homeWin + awayWin),
    dc1X_1Up: Math.min(0.98, Math.max(homeWin + draw, oneUpHome + draw * 0.35)),
    dcX2_1Up: Math.min(0.98, Math.max(awayWin + draw, oneUpAway + draw * 0.35)),
    over0_5,
    over1_5,
    over2_5,
    over3_5,
    earlyOver0_5,
    earlyOver1_5,
    asianOver2_0: Math.min(0.96, asianOver2_0),
    asianOver3_0: Math.min(0.92, asianOver3_0),
    homeOver0_5,
    homeOver1_5,
    homeOver2_5,
    homeOver3_5,
    awayOver0_5,
    awayOver1_5,
    awayOver2_5,
    awayOver3_5,
    anyTeamOver1_5,
    bttsYes,
    btts2Plus,
    bttsBothHalves,
    noDrawAndBtts,
    highestScoringHalf1H,
    highestScoringHalf2H,
    highestScoringHalfEq,
    fhHomeWinToNil,
    fhAwayWinToNil,
    shHomeWinToNil,
    shAwayWinToNil,
    anyLead1Goal,
    anyLead2Goals,
    anyLead3Goals,
    firstGoalHome,
    firstGoalAway,
    dnbHome: (homeWin + awayWin) > 0 ? homeWin / (homeWin + awayWin) : 0.5,
    dnbAway: (homeWin + awayWin) > 0 ? awayWin / (homeWin + awayWin) : 0.5,
    // Combo probabilities (exact score-grid sums)
    homeAndO15,
    awayAndO15,
    drawAndO15,
    homeAndO25,
    awayAndO25,
    drawAndO25,
    homeAndGG,
    awayAndGG,
    drawAndGG,
    dc1XAndO15,
    dcX2AndO15,
    dc12AndO15,
    dc1XAndGG,
    dcX2AndGG,
    dc12AndGG,
    dc1XAndNG,
    dcX2AndNG,
    dc12AndNG,
    bttsAndO25,
    homeOrO25,
    homeOrU25,
    drawOrO25,
    drawOrU25,
    awayOrO25,
    awayOrU25,
    homeOrGG,
    drawOrGG,
    awayOrGG,
    homeOrAnyCS,
    drawOrAnyCS,
    awayOrAnyCS,
    ggOrO25,
    fhOrFtHome,
    fhOrFtDraw,
    fhOrFtAway,
    dc1XAnd1HGG,
    dcX2And1HGG,
    dc1XAnd2HGG,
    dcX2And2HGG,
    // Halves & Multi-goals (joint score-grid derived)
    winEitherHalfHome,
    winEitherHalfAway,
    goalInBothHalves,
    homeScoreBothHalves,
    awayScoreBothHalves,
    bothHalvesOver1_5,
    fhHome,
    fhDraw,
    fhAway,
    fhGG,
    fhHomeAndO15,
    fhAwayAndO15,
    fhHomeO15,
    fhDC1X: Math.min(0.97, fhHome + fhDraw),
    fhDCX2: Math.min(0.97, fhAway + fhDraw),
    fhDC12: Math.min(0.96, fhHome + fhAway),
    fhDC1XAndO15,
    fhDCX2AndO15,
    fhDC12AndO15,
    fhDC1XAndU15,
    fhDCX2AndU15,
    fhDC12AndU15,
    fhOver0_5,
    fhOver1_5,
    fhHomeOver0_5,
    fhAwayOver0_5,
    shHome,
    shDraw,
    shAway,
    shGG,
    shHomeAndO15,
    shAwayAndO15,
    shDC1X: Math.min(0.97, shHome + shDraw),
    shDCX2: Math.min(0.97, shAway + shDraw),
    shDC12: Math.min(0.96, shHome + shAway),
    shDC1XAndO15,
    shDCX2AndO15,
    shDC12AndO15,
    shDC1XAndU15,
    shDCX2AndU15,
    shDC12AndU15,
    shOver0_5,
    shOver1_5,
    shHomeOver0_5,
    shAwayOver0_5,
    multigoals: {
      '1-2': pG1 + pG2,
      '1-3': pG1 + pG2 + pG3,
      '1-4': pG1 + pG2 + pG3 + pG4,
      '1-5': pG1 + pG2 + pG3 + pG4 + pG5,
      '2-3': pG2 + pG3,
      '2-4': pG2 + pG3 + pG4,
      '2-5': pG2 + pG3 + pG4 + pG5,
      '2-6': pG2 + pG3 + pG4 + pG5 + pG6,
      '3-5': pG3 + pG4 + pG5,
    },
    homeMultigoals: {
      '1-2': pH1 + pH2,
      '1-3': pH1 + pH2 + pH3,
      '2-3': pH2 + pH3,
    },
    awayMultigoals: {
      '1-2': pA1 + pA2,
      '1-3': pA1 + pA2 + pA3,
      '2-3': pA2 + pA3,
    },
    fhMultigoals: {
      '1-2': fh1 + fh2,
      '1-3': fh1 + fh2 + fh3,
    },
    shMultigoals: {
      '1-2': sh1 + sh2,
      '1-3': sh1 + sh2 + sh3,
    },
  }
}

export function poissonOverCorners(lambdaCorners, threshold) {
  if (!Number.isFinite(threshold) || threshold < 0) return 0.5
  let cdf = 0
  const kMax = Math.min(80, Math.floor(threshold))
  for (let k = 0; k <= kMax; k++) {
    cdf += poissonPmf(lambdaCorners, k)
  }
  return Math.max(0.05, Math.min(0.95, 1 - cdf))
}

