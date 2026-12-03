/** Variables substituted into a landing squash commit message template. */

export interface CommitMessageVars {
  taskSlug: string;
  taskShortDescription: string;
  shortAgenticDescriptionOfChanges: string;
  relatedIntentSlugs: readonly string[];
}
