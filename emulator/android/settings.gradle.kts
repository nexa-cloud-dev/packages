pluginManagement { repositories { google(); mavenCentral(); gradlePluginPortal() } }
dependencyResolutionManagement { repositories { google(); mavenCentral() } }
rootProject.name = "push-test"
include(":app", ":sdk")
project(":sdk").projectDir = file("../../android")
