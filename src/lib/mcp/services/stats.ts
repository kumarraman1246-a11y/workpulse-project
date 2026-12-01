import { ProposalStatus, InvitationStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export async function getMyApplicationStatsForMcp(
  freelancerId: string,
  options?: { timeframeDays?: number }
) {
  const days = options?.timeframeDays
    ? Math.min(Math.max(options.timeframeDays, 7), 365)
    : undefined;
  const cutoff = days ? new Date(Date.now() - days * 24 * 60 * 60 * 1000) : undefined;

  const [proposals, invitations, contractsCount] = await Promise.all([
    prisma.proposal.findMany({
      where: {
        freelancerId,
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
      select: {
        status: true,
        bidAmount: true,
        createdAt: true,
        job: {
          select: {
            category: true,
            type: true,
          },
        },
      },
    }),
    prisma.interviewInvitation.findMany({
      where: {
        freelancerId,
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
      select: {
        status: true,
      },
    }),
    prisma.contract.count({
      where: {
        freelancerId,
        ...(cutoff ? { createdAt: { gte: cutoff } } : {}),
      },
    }),
  ]);

  const counts = {
    pending: 0,
    underReview: 0,
    shortlisted: 0,
    accepted: 0,
    rejected: 0,
    withdrawn: 0,
  };

  const categoryCounts = new Map<string, number>();
  const fixedBids: number[] = [];
  const hourlyBids: number[] = [];

  for (const p of proposals) {
    switch (p.status) {
      case ProposalStatus.PENDING:
        counts.pending++;
        break;
      case ProposalStatus.UNDER_REVIEW:
        counts.underReview++;
        break;
      case ProposalStatus.SHORTLISTED:
        counts.shortlisted++;
        break;
      case ProposalStatus.ACCEPTED:
        counts.accepted++;
        break;
      case ProposalStatus.REJECTED:
        counts.rejected++;
        break;
      case ProposalStatus.WITHDRAWN:
        counts.withdrawn++;
        break;
    }

    if (p.job?.category) {
      categoryCounts.set(
        p.job.category,
        (categoryCounts.get(p.job.category) ?? 0) + 1
      );
    }
    if (p.job?.type === "FIXED") fixedBids.push(p.bidAmount);
    if (p.job?.type === "HOURLY") hourlyBids.push(p.bidAmount);
  }

  const invitationCounts = {
    total: invitations.length,
    pending: invitations.filter((i) => i.status === InvitationStatus.PENDING).length,
    accepted: invitations.filter((i) => i.status === InvitationStatus.ACCEPTED).length,
    declined: invitations.filter((i) => i.status === InvitationStatus.DECLINED).length,
    expired: invitations.filter((i) => i.status === InvitationStatus.EXPIRED).length,
  };

  const avg = (arr: number[]) =>
    arr.length > 0
      ? Math.round((arr.reduce((s, n) => s + n, 0) / arr.length) * 100) / 100
      : null;

  const topCategories = Array.from(categoryCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([category, applications]) => ({ category, applications }));

  return {
    timeframeDays: days ?? "all_time",
    totalApplications: proposals.length,
    statusBreakdown: counts,
    interviewInvitations: invitationCounts,
    contractsStartedCount: contractsCount,
    applicationTrends: {
      topCategoriesApplied: topCategories,
      averageFixedBid: avg(fixedBids),
      averageHourlyBid: avg(hourlyBids),
    },
    dataSourceNotice:
      "All counts reflect your actual Proposal, InterviewInvitation, and Contract records on WorkPulse.",
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]
    : Math.round(((sorted[mid - 1] + sorted[mid]) / 2) * 100) / 100;
}

export async function getMarketInsightsForMcp(input: {
  skills?: string[];
  category?: string;
  timeframeDays?: number;
  experienceLevel?: "ENTRY" | "INTERMEDIATE" | "EXPERT";
}) {
  const days = Math.min(Math.max(input.timeframeDays ?? 30, 7), 90);
  const now = new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);

  const jobs = await prisma.job.findMany({
    where: {
      status: "OPEN",
      createdAt: { gte: cutoff },
      ...(input.category ? { category: input.category } : {}),
      ...(input.experienceLevel ? { experienceLevel: input.experienceLevel } : {}),
      ...(input.skills && input.skills.length > 0
        ? { skills: { hasSome: input.skills } }
        : {}),
      OR: [
        { expiresAt: null },
        { expiresAt: { isSet: false } },
        { expiresAt: { gt: now } },
      ],
    },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: {
      category: true,
      skills: true,
      type: true,
      budget: true,
      hourlyMin: true,
      hourlyMax: true,
      experienceLevel: true,
      proposalsCount: true,
    },
  });

  const skillFreq = new Map<string, number>();
  const categoryDist = new Map<string, number>();
  const expDist = new Map<string, number>();
  const fixedBudgets: number[] = [];
  const hourlyMidpoints: number[] = [];
  let totalProposals = 0;

  for (const job of jobs) {
    categoryDist.set(job.category, (categoryDist.get(job.category) ?? 0) + 1);
    expDist.set(job.experienceLevel, (expDist.get(job.experienceLevel) ?? 0) + 1);
    totalProposals += job.proposalsCount ?? 0;

    for (const s of job.skills || []) {
      const clean = s.trim();
      if (clean) skillFreq.set(clean, (skillFreq.get(clean) ?? 0) + 1);
    }

    if (job.type === "FIXED" && typeof job.budget === "number" && job.budget > 0) {
      fixedBudgets.push(job.budget);
    }
    if (job.type === "HOURLY") {
      const vals = [job.hourlyMin, job.hourlyMax].filter(
        (v): v is number => typeof v === "number" && v > 0
      );
      if (vals.length > 0) {
        hourlyMidpoints.push(vals.reduce((a, b) => a + b, 0) / vals.length);
      }
    }
  }

  const frequentlyRequestedSkills = Array.from(skillFreq.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([skill, jobCount]) => ({ skill, jobCount }));

  const categoryDistribution = Array.from(categoryDist.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([category, jobCount]) => ({ category, jobCount }));

  const experienceLevelDistribution = Array.from(expDist.entries()).map(
    ([experienceLevel, jobCount]) => ({ experienceLevel, jobCount })
  );

  return {
    timeframeDays: days,
    observedOpenJobsCount: jobs.length,
    averageProposalsPerJob:
      jobs.length > 0
        ? Math.round((totalProposals / jobs.length) * 10) / 10
        : null,
    frequentlyRequestedSkills,
    budgetAndRateRanges: {
      fixedBudgetSampleCount: fixedBudgets.length,
      fixedMin: fixedBudgets.length > 0 ? Math.min(...fixedBudgets) : null,
      fixedMax: fixedBudgets.length > 0 ? Math.max(...fixedBudgets) : null,
      fixedMedian: median(fixedBudgets),
      hourlySampleCount: hourlyMidpoints.length,
      hourlyMin: hourlyMidpoints.length > 0 ? Math.min(...hourlyMidpoints) : null,
      hourlyMax: hourlyMidpoints.length > 0 ? Math.max(...hourlyMidpoints) : null,
      hourlyMedianMidpoint: median(hourlyMidpoints),
    },
    categoryDistribution,
    experienceLevelDistribution,
    marketObservations:
      jobs.length === 0
        ? ["No open WorkPulse jobs matched the selected filters in this timeframe."]
        : [
            `Observed ${jobs.length} open WorkPulse job(s) over the last ${days} days.`,
            frequentlyRequestedSkills[0]
              ? `Most frequently requested skill in this sample: ${frequentlyRequestedSkills[0].skill} (${frequentlyRequestedSkills[0].jobCount} jobs).`
              : "No skill tags present in matching jobs.",
          ],
    dataCoverageAndLimitations:
      "Insights are derived strictly from currently OPEN, non-expired jobs on WorkPulse (up to 200 most recent matches) and do not represent the broader external freelancing market.",
  };
}
