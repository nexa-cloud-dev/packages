pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
// The very files that are published, not the source: made by scripts/publish-maven.py.
dependencyResolutionManagement { repositories { google(); mavenCentral(); maven(uri("maven")) { content { includeGroup("io.github.nexa-cloud-dev") } } } }
rootProject.name = "push-test"
include(":app")
