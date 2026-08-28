function mapProfile(voyagerPayloads, domFallback) {
  const profile = {
    name: null,
    headline: null,
    location: null,
    about: null,
    experience: [],
    education: [],
    skills: [],
    certifications: [],
    languages: [],
    images: { profile: null, background: null },
  };

  for (const { json } of voyagerPayloads) {
    const elements = json?.elements || json?.included || [];
    for (const el of elements) {
      if (el.firstName || el.lastName) {
        profile.name = [el.firstName, el.lastName].filter(Boolean).join(' ') || profile.name;
      }
      if (el.headline) profile.headline = el.headline;
      if (el.geoLocationName || el.locationName) profile.location = el.geoLocationName || el.locationName;
      if (el.summary) profile.about = el.summary;

      if (el.$type?.includes('Position') || el.companyName) {
        profile.experience.push({
          title: el.title || null,
          company: el.companyName || null,
          duration: el.dateRange || null,
          description: el.description || null,
        });
      }

      if (el.$type?.includes('Education') || el.schoolName) {
        profile.education.push({
          school: el.schoolName || null,
          degree: el.degreeName || null,
          field: el.fieldOfStudy || null,
          duration: el.dateRange || null,
        });
      }

      if (el.$type?.includes('Skill') || (el.name && el.endorsementCount !== undefined)) {
        profile.skills.push(el.name);
      }

      if (el.$type?.includes('Certification')) {
        profile.certifications.push({
          name: el.name || null,
          authority: el.authority || null,
        });
      }

      if (el.$type?.includes('Language')) {
        profile.languages.push(el.name);
      }

      if (el.rootUrl && el.artifacts) {
        profile.images.profile = el.rootUrl + (el.artifacts[el.artifacts.length - 1]?.fileIdentifyingUrlPathSegment || '');
      }
    }
  }

  if (domFallback) {
    profile.name = profile.name || domFallback.name;
    profile.headline = profile.headline || domFallback.headline;
  }

  return profile;
}

module.exports = { mapProfile };
